import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff, type SpawnHandle } from '../../game/registry';
import { Rng } from '../../core/rng';
import type { RoadEdge, RoadGraph } from '../../world/types';
import { kindOf } from '../traffic/kinds';
import { EX } from './config';
import { FlowField } from './FlowField';
import { Papers } from './Papers';
import { Proxies } from './Proxies';
import { Jam, JF } from './Jam';
import { Sirens } from './Sirens';
import { WK, WM, Walkers, type WalkerSteer } from './Walkers';

/**
 * T8-N06 · Exodus: the evacuation orchestrator (ctx.features.exodus).
 * Everything lives in ROOT space: `root` is a top-level scene group moved by the floating origin, so
 * rootSpace = LOCAL − root.position stays put across shifts (walkers, jam, field, doors, threat, buses).
 */

export type ExodusPhase = 'idle' | 'alert' | 'pour' | 'exodus' | 'clear';

export interface ExodusZone {
  kind: 'city' | 'town' | 'here';
  name: string;
  /** Root space centre + half extents (rect) or radius (circle). */
  cx: number;
  cz: number;
  hw: number;
  hd: number;
  circle: boolean;
}

export interface ExodusThreatInput {
  /** LOCAL position. */
  x: number;
  z: number;
  radius?: number;
  /** Seconds to impact (game time); unknown = undefined. */
  eta?: number;
  kind?: string;
  /** T8-N06-b: follow a live threat (its position is re-sampled every EX.trackS s): the kaiju, the UFO, a tornado. */
  track?: ThreatTrack;
  /** Tornado id (-1 / undefined = the nearest live one). */
  trackId?: number;
  /** A live LOCAL position object to read (the UFO's disc centre). */
  live?: THREE.Vector3;
}

export type ThreatTrack = 'kaiju' | 'ufo' | 'tornado';

interface Threat {
  x: number;
  z: number;
  r: number;
  eta: number; // < 0 unknown
  kind: string;
  fieldX: number;
  fieldZ: number;
  /** Live tracking ('' = a fixed point). */
  track: ThreatTrack | '';
  trackId: number;
  live: THREE.Vector3 | null;
  /** Last live sample (game s of the evacuation clock). */
  sampledAt: number;
}

interface Exit {
  x: number;
  z: number;
  g: RoadGraph;
  e: RoadEdge;
  seg: number;
  dir: 1 | -1;
  lanes: number;
}

interface Door {
  x: number;
  z: number;
  y: number;
  rate: number;
  acc: number;
}

interface Bus {
  pts: Float32Array;
  cum: Float32Array;
  len: number;
  s: number;
  wait: number;
  slot: number;
  paint: number;
  alive: boolean;
  boarded: number;
  x: number;
  z: number;
}

interface Roof {
  x: number;
  y: number;
  z: number;
  people: number[];
  nextLift: number;
  heli: SpawnHandle | null;
}

const THREAT_R: Record<string, number> = {
  meteor: 700, shower: 1200, nuke: 3000, eruption: 3000, volcanobirth: 2500, islandparoxysm: 2500, tornado: 900, ufo: 1500,
  kaiju: 1500, quake: 2000, tsunami: 2500, moonfall: 5000, apocalypse: 3000, skyfall: 1000, sinkhole: 600, colossus: 900,
};
const TRACKABLE: Record<string, ThreatTrack> = { kaiju: 'kaiju', ufo: 'ufo', tornado: 'tornado' };
const LOOSE_EVENTS: [string, string][] = [
  ['eruption.start', 'eruption'], ['tsunami.start', 'tsunami'], ['meteor.shower', 'shower'], ['moonfall.start', 'moonfall'],
  ['ufo.arrive', 'ufo'], ['kaiju.rise', 'kaiju'], ['apocalypse.start', 'apocalypse'], ['tornado.spawn', 'tornado'],
];

const NAME_HOLD = 'exodus';
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _dir = { x: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);

export class ExodusSystem implements FeatureSystem, WalkerSteer {
  readonly name = 'exodus';
  root!: THREE.Group;
  walkers: Walkers | null = null;
  /** T8-N06-b: C01 pool people for the walkers nearest the camera. */
  proxies: Proxies | null = null;
  /** T8-N06-b: papers blowing through the emptied streets. */
  papers: Papers | null = null;
  private camAgl = 0;
  jam: Jam | null = null;
  sirens: Sirens | null = null;
  phase: ExodusPhase = 'idle';
  zone: ExodusZone | null = null;
  threat: Threat | null = null;
  field: FlowField | null = null;
  private building: FlowField | null = null;
  exits: Exit[] = [];
  private doors: Door[] = [];
  private buses: Bus[] = [];
  private busMesh: THREE.InstancedMesh | null = null;
  private busJ: THREE.InstancedBufferAttribute | null = null;
  private roofs: Roof[] = [];
  private roofIds: number[] = [];
  /** Game seconds since the evacuation started. */
  t = 0;
  private clearAt = -1;
  private seed = 1;
  private lastStandDone = false;
  private lastStandUntil = -1;
  private ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private hornAt = 0;
  private farHornAt = 0;
  private alarmAt = 0;
  private crowdAt = 0;
  private scareAt = 0;
  private spawnAcc = 0;
  private lastHit = { x: 0, z: 0, t: -9 };
  private autoCooldown = 0;
  private sirenLocal: number[] = [];
  standaloneJams = 0;
  private off: (() => void)[] = [];
  private chip: { setLabel(t: string): void } | null = null;
  private banner = new AlertBanner();
  private realT = 0;
  /** R04 density before our jams silenced the live traffic (null = untouched). */
  private trafficWas: string | null = null;
  stats = { spawned: 0, exited: 0, boarded: 0, lifted: 0, ragdolls: 0, dived: 0, lastStand: 0, evacuations: 0, threats: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    this.root = new THREE.Group();
    this.root.name = 'exodus';
    this.root.userData.owner = 'exodus';
    ctx.engine.scene.add(this.root);
    const mobile = ctx.quality.isMobile;
    const cap = mobile ? EX.walkersPhone : ctx.quality.level === 'low' ? Math.round(EX.walkers / 2) : EX.walkers;
    this.walkers = new Walkers(ctx, cap, this.root);
    this.proxies = new Proxies(ctx, this.walkers, this.root);
    this.papers = new Papers(ctx, this.root);
    const jc = mobile ? EX.jamCarsPhone : EX.jamCars;
    this.jam = new Jam(ctx, Math.round(jc * 1.6) + 96, this.root);
    this.jam.hooks = {
      onPromote: (r, sp) => this.onPromote(r, sp),
      onHardHit: (x, y, z, sp) => this.onHardHit(x, y, z, sp),
    };
    this.sirens = new Sirens(this.root, 16);
    // buses: one instanced mesh with the jam material
    const bk = kindOf('bus');
    if (bk.geo) {
      const g2 = new THREE.BufferGeometry();
      for (const n of Object.keys(bk.geo.attributes)) g2.setAttribute(n, bk.geo.getAttribute(n));
      if (bk.geo.index) g2.setIndex(bk.geo.index);
      this.busJ = new THREE.InstancedBufferAttribute(new Float32Array(16 * 4), 4).setUsage(THREE.DynamicDrawUsage);
      g2.setAttribute('iJam', this.busJ);
      this.busMesh = new THREE.InstancedMesh(g2, this.jam.mat, 16);
      this.busMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.busMesh.count = 0;
      this.busMesh.visible = false;
      this.busMesh.castShadow = true;
      this.busMesh.frustumCulled = false;
      this.busMesh.name = 'exodus.buses';
      this.busMesh.userData.owner = 'exodus';
      this.root.add(this.busMesh);
    }
    // events
    const ev = ctx.events;
    this.off.push(ev.on('damage.hit', (e) => this.onHit(e.input.position, e.input.radius, e.input.impulse, false)));
    this.off.push(ev.on('explosion', (e) => this.onHit(e.position, e.radius, e.force, true)));
    this.off.push(ev.on('physicsBudget.cleanup', (e) => {
      if (e.owner === null || e.owner === 'exodus') this.jam?.clearWrecks();
    }));
    this.off.push(ev.on('chaosEvent', (e) => {
      const r = THREAT_R[e.id];
      if (r) this.onThreat({ x: e.position.x, z: e.position.z, radius: r, kind: e.id, track: TRACKABLE[e.id] }, true);
    }));
    this.off.push(ev.on('meteorIncoming', (e) => {
      if (e.size === 'small') return;
      const r = e.size === 'big' ? 500 : e.size === 'giant' ? 1500 : 4000;
      this.onThreat({ x: e.position.x, z: e.position.z, radius: r, eta: e.eta, kind: 'meteor' }, true);
    }));
    // live threats from their own features (Spawn menu / commands, not only the chaos director): followed live
    this.off.push(ev.on('kaiju', (e) => {
      if (e.state === 'rise') this.onThreat({ x: e.position.x, z: e.position.z, radius: THREAT_R.kaiju, kind: 'kaiju', track: 'kaiju' }, true);
      else if (e.state === 'down' || e.state === 'off' || e.state === 'fall') this.untrack('kaiju');
    }));
    this.off.push(ev.on('ufo', (e) => {
      if (e.state === 'arrive') this.onThreat({ x: e.position.x, z: e.position.z, radius: THREAT_R.ufo, kind: 'ufo', track: 'ufo', live: e.position }, true);
      else if (e.state === 'wreck' || e.state === 'off') this.untrack('ufo');
    }));
    this.off.push(ev.on('tornado', (e) => {
      if (e.state === 'spawn') this.onThreat({ x: e.position.x, z: e.position.z, radius: THREAT_R.tornado, kind: 'tornado', track: 'tornado', trackId: e.id }, true);
      else if (e.state === 'end') this.untrack('tornado', e.id);
    }));
    const anyEv = ev as unknown as { on(name: string, fn: (e: unknown) => void): () => void };
    for (const [name, kind] of LOOSE_EVENTS) {
      try {
        this.off.push(anyEv.on(name, (e) => {
          const p = (e as { position?: { x: number; z: number } } | null)?.position;
          const h = this.ctx.control.handoff(this.ho);
          this.onThreat({ x: p?.x ?? h.position.x, z: p?.z ?? h.position.z, radius: THREAT_R[kind] ?? 1500, kind }, true);
        }));
      } catch {
        /* unknown event names are fine */
      }
    }
    try {
      this.chip = ctx.ui.addButton({
        id: 'exodus.chip', slot: 'chip', label: 'EXODUS', icon: '🚨', modes: 'all', priority: 2,
        visible: () => this.phase !== 'idle',
        onPress: () => this.filmCrowd(),
      });
    } catch {
      this.chip = null;
    }
  }

  // ─────────────────────────────── coordinates ───────────────────────────────
  /** LOCAL → root space (x / z). */
  rx(x: number): number {
    return x - this.root.position.x;
  }
  rz(z: number): number {
    return z - this.root.position.z;
  }
  private player(): Handoff {
    return this.ctx.control.handoff(this.ho);
  }

  // ─────────────────────────────── zones + exits ───────────────────────────────
  zoneCity(): ExodusZone {
    const B = CONFIG.world.cityBounds;
    const o = this.ctx.origin.offset;
    const cx = (B.minX + B.maxX) / 2 - o.x, cz = (B.minZ + B.maxZ) / 2 - o.z;
    return { kind: 'city', name: 'the city', cx: this.rx(cx), cz: this.rz(cz), hw: (B.maxX - B.minX) / 2 + 40, hd: (B.maxZ - B.minZ) / 2 + 40, circle: false };
  }

  zoneTown(): ExodusZone | null {
    const towns = this.ctx.features.towns;
    if (!towns) return null;
    let list: { site: { ax: number; az: number; len: number; name: string }; dist: number }[] = [];
    try {
      list = towns.known(1);
    } catch {
      return null;
    }
    const t = list[0];
    if (!t || t.dist > 2500) return null;
    const o = this.ctx.origin.offset;
    const r = Math.max(260, t.site.len / 2 + 220);
    return { kind: 'town', name: t.site.name, cx: this.rx(t.site.ax - o.x), cz: this.rz(t.site.az - o.z), hw: r, hd: r, circle: true };
  }

  zoneHere(x: number, z: number, radius = EX.hereRadius): ExodusZone {
    const r = Math.max(200, Math.min(EX.maxSide / 2, radius));
    return { kind: 'here', name: 'here', cx: this.rx(x), cz: this.rz(z), hw: r, hd: r, circle: true };
  }

  /** The zone you stand in (city ≤ 1 km past its edge, else a town ≤ 2.5 km, else a circle round you). */
  zoneAuto(x: number, z: number): ExodusZone {
    const c = this.zoneCity();
    if (Math.abs(this.rx(x) - c.cx) < c.hw + 1000 && Math.abs(this.rz(z) - c.cz) < c.hd + 1000) return c;
    return this.zoneTown() ?? this.zoneHere(x, z);
  }

  inside(z0: ExodusZone, x: number, z: number): boolean {
    const dx = x - z0.cx, dz = z - z0.cz;
    return z0.circle ? dx * dx + dz * dz < z0.hw * z0.hw : Math.abs(dx) < z0.hw && Math.abs(dz) < z0.hd;
  }

  private graphs(): RoadGraph[] {
    const out: RoadGraph[] = [];
    try {
      if (this.ctx.world.data?.roads) out.push(this.ctx.world.data.roads);
    } catch {
      /* no city */
    }
    try {
      const h = this.ctx.highways?.graph;
      if (h && h.edges.length) out.push(h);
    } catch {
      /* no highways */
    }
    return out;
  }

  private findExits(z0: ExodusZone): Exit[] {
    const raw: Exit[] = [];
    const R = this.root.position;
    for (const g of this.graphs()) {
      for (const e of g.edges) {
        const P = e.points;
        if (!P || P.length < 2) continue;
        for (let i = 0; i + 1 < P.length; i++) {
          const ax = P[i].x - R.x, az = P[i].z - R.z, bx = P[i + 1].x - R.x, bz = P[i + 1].z - R.z;
          const ia = this.inside(z0, ax, az), ib = this.inside(z0, bx, bz);
          if (ia === ib) continue;
          raw.push({ x: ia ? bx : ax, z: ia ? bz : az, g, e, seg: i, dir: ia ? 1 : -1, lanes: e.lanes || 2 });
        }
      }
    }
    // the biggest roads first, one exit per 120 m
    raw.sort((a, b) => b.lanes - a.lanes);
    const out: Exit[] = [];
    for (const x of raw) {
      if (out.some((o) => (o.x - x.x) * (o.x - x.x) + (o.z - x.z) * (o.z - x.z) < 120 * 120)) continue;
      out.push(x);
      if (out.length >= 10) break;
    }
    return out;
  }

  /** Root-space polyline (x y z) from an exit outward along the road graphs, up to maxLen m. */
  private route(ex: Exit, maxLen: number): number[] {
    const R = this.root.position;
    const pts: number[] = [];
    let len = 0;
    let px = ex.x, pz = ex.z;
    const P0 = ex.e.points[ex.dir > 0 ? ex.seg : ex.seg + 1];
    pts.push(px, P0.y, pz);
    let g = ex.g, e = ex.e, dir = ex.dir;
    let i = ex.dir > 0 ? ex.seg + 1 : ex.seg;
    const seen = new Set<RoadEdge>();
    for (let hops = 0; hops < 200 && len < maxLen; hops++) {
      seen.add(e);
      const P = e.points;
      for (; i >= 0 && i < P.length && len < maxLen; i += dir) {
        const x = P[i].x - R.x, z = P[i].z - R.z;
        const d = Math.sqrt((x - px) * (x - px) + (z - pz) * (z - pz));
        if (d < 0.5) continue;
        len += d;
        pts.push(x, P[i].y, z);
        px = x;
        pz = z;
      }
      if (len >= maxLen) break;
      // the continuation with the smallest turn (any graph, endpoints within 6 m)
      const n = pts.length;
      const hx = pts[n - 3] - pts[n - 6], hz = pts[n - 1] - pts[n - 4];
      const hl = Math.max(1e-3, Math.sqrt(hx * hx + hz * hz));
      let best: { g: RoadGraph; e: RoadEdge; dir: 1 | -1 } | null = null, bestDot = -0.5;
      const idx = this.endIndex();
      const ci = Math.floor((px + R.x) / 16), cj = Math.floor((pz + R.z) / 16);
      for (let di = -1; di <= 1; di++)
        for (let dj = -1; dj <= 1; dj++) {
          const list = idx.get((ci + di) * 100003 + (cj + dj));
          if (!list) continue;
          for (const it of list) {
            const ee = it.e;
            if (seen.has(ee)) continue;
            const end = it.end;
            const q = end === 0 ? ee.points[0] : ee.points[ee.points.length - 1];
            const dx = q.x - R.x - px, dz = q.z - R.z - pz;
            if (dx * dx + dz * dz > 36) continue;
            const nxt = end === 0 ? ee.points[1] : ee.points[ee.points.length - 2];
            const tx = nxt.x - q.x, tz = nxt.z - q.z;
            const tl = Math.max(1e-3, Math.sqrt(tx * tx + tz * tz));
            let dot = (tx * hx + tz * hz) / (tl * hl);
            dot += ((ee.lanes || 2) - 2) * 0.03; // big roads win ties
            if (dot > bestDot) {
              bestDot = dot;
              best = { g: it.g, e: ee, dir: end === 0 ? 1 : -1 };
            }
          }
        }
      if (!best) break;
      g = best.g;
      e = best.e;
      dir = best.dir;
      i = dir > 0 ? 1 : e.points.length - 2;
    }
    void g;
    return pts;
  }

  /** Edge endpoints by 16 m cell (LOCAL coords; rebuilt when the graphs grow or the origin moves). */
  private endIdx: Map<number, { g: RoadGraph; e: RoadEdge; end: 0 | 1 }[]> | null = null;
  private endIdxKey = '';
  private endIndex(): Map<number, { g: RoadGraph; e: RoadEdge; end: 0 | 1 }[]> {
    const gs = this.graphs();
    const key = `${gs.map((g) => g.edges.length).join(',')}|${this.ctx.highways?.graphVersion ?? 0}|${this.ctx.origin.offset.x},${this.ctx.origin.offset.z}`;
    if (this.endIdx && key === this.endIdxKey) return this.endIdx;
    const m = new Map<number, { g: RoadGraph; e: RoadEdge; end: 0 | 1 }[]>();
    for (const g of gs)
      for (const e of g.edges) {
        if (!e.points || e.points.length < 2) continue;
        for (const end of [0, 1] as const) {
          const q = end === 0 ? e.points[0] : e.points[e.points.length - 1];
          const k = Math.floor(q.x / 16) * 100003 + Math.floor(q.z / 16);
          let l = m.get(k);
          if (!l) m.set(k, (l = []));
          l.push({ g, e, end });
        }
      }
    this.endIdx = m;
    this.endIdxKey = key;
    return m;
  }

  /** Lane offsets (m right of the centreline) of an edge: both = every lane (contraflow), one = the outbound side. */
  private lanesOf(e: RoadEdge, dirs: 'one' | 'both'): number[] {
    const L = Math.max(1, e.lanes || 2);
    const w = e.laneW ?? Math.min(3.8, (e.width || 7) / L);
    const out: number[] = [];
    if (dirs === 'both' || e.oneWay) for (let i = 0; i < L; i++) out.push((i - (L - 1) / 2) * w);
    else {
      const n = Math.max(1, Math.floor(L / 2));
      const o = e.laneOffset ?? w / 2;
      for (let i = 0; i < n; i++) out.push(o + i * w);
    }
    return out;
  }

  // ─────────────────────────────── evacuate ───────────────────────────────

  /** Start (or restart) an evacuation of a zone. Returns a report. */
  evacuate(zone?: ExodusZone | 'city' | 'town' | 'here', radius?: number): string {
    if (!this.walkers || !this.jam) return 'error: exodus is not ready';
    const ctx = this.ctx;
    const h = this.player();
    let z0: ExodusZone | null;
    if (zone === 'city') z0 = this.zoneCity();
    else if (zone === 'town') z0 = this.zoneTown();
    else if (zone === 'here') z0 = this.zoneHere(h.position.x, h.position.z, radius);
    else z0 = zone ?? this.zoneAuto(h.position.x, h.position.z);
    if (!z0) return 'error: no town nearby (try exodus city / exodus here)';
    if (this.phase !== 'idle') this.reset(true);
    this.zone = z0;
    this.phase = 'alert';
    this.t = 0;
    this.clearAt = -1;
    this.lastStandDone = false;
    this.seed = (Math.floor(z0.cx * 0.01) * 7919 + Math.floor(z0.cz * 0.01) * 104729 + this.stats.evacuations * 31) | 0;
    this.stats.evacuations++;
    this.exits = this.findExits(z0);
    if (this.exits.length === 0) {
      // no roads leave: four exits on the edge
      for (let k = 0; k < 4; k++) {
        const a = (k * Math.PI) / 2;
        const x = z0.cx + Math.cos(a) * z0.hw, z = z0.cz + Math.sin(a) * z0.hd;
        this.exits.push({ x, z, g: { nodes: [], edges: [] }, e: { id: -1, a: 0, b: 0, kind: 'street' as RoadEdge['kind'], lanes: 2, width: 7, sidewalk: 0, points: [], oneWay: false, speedLimitKmh: 50 }, seg: 0, dir: 1, lanes: 2 });
      }
    }
    this.buildField();
    this.placeSirens(z0);
    this.buildJams();
    this.buildDoors(z0);
    this.buildRoofs(z0);
    // the alert: phones up across the zone (C04 crowds + NPCs), sirens wind up
    const c = _v.set(z0.cx + this.root.position.x, h.position.y, z0.cz + this.root.position.z);
    try {
      ctx.npcs.film?.(c, true, 0, Math.max(z0.hw, z0.hd) * 1.2, 0.85);
    } catch {
      /* C04 optional */
    }
    this.banner.show(`Evacuate ${z0.name === 'here' ? 'this area' : z0.name} now`, this.threat ? `${this.threat.kind[0].toUpperCase()}${this.threat.kind.slice(1)} incoming. Leave by the nearest exit, do not use the highway.` : 'Leave by the nearest exit. Follow the sirens. Do not return until the all clear.', 6500, this.realT);
    ctx.audio.cineExodus?.phoneAlert();
    ctx.events.emit('vibrate', { pattern: [400, 200, 400, 200, 400] });
    try {
      const tr = ctx.features.traffic as { panic?(p: THREE.Vector3, r: number): number } | undefined;
      tr?.panic?.(c, Math.max(z0.hw, z0.hd));
    } catch {
      /* R04 optional */
    }
    ctx.events.emit('perf.prewarm' as never, { key: 'exodus' } as never);
    return `exodus: evacuating ${z0.name} (${z0.circle ? `r ${Math.round(z0.hw)} m` : `${Math.round(z0.hw * 2)}×${Math.round(z0.hd * 2)} m`}), ${this.exits.length} exits, ${this.jam.count} cars in the jam, ${this.doors.length} doors, ${this.roofs.length} rooftop groups`;
  }

  private buildField(): void {
    const z0 = this.zone;
    if (!z0) return;
    const ctx = this.ctx;
    const cell = ctx.quality.isMobile ? EX.cellPhone : EX.cell;
    const half = Math.min(EX.maxSide / 2, Math.max(z0.hw, z0.hd) + 120);
    const exits: number[] = [];
    const th = this.threat;
    for (const e of this.exits) {
      // exits inside the threat's reach are closed
      if (th && (e.x - th.x) * (e.x - th.x) + (e.z - th.z) * (e.z - th.z) < th.r * th.r * 0.5) continue;
      exits.push(e.x, e.z);
    }
    if (exits.length === 0) for (const e of this.exits) exits.push(e.x, e.z);
    const lots: { x: number; z: number; w: number; d: number; yaw: number }[] = [];
    try {
      for (const b of ctx.world.data.buildings) lots.push(b);
    } catch {
      /* no city */
    }
    const f = new FlowField(ctx, {
      cx: z0.cx, cz: z0.cz, hw: half, hd: half, cell, rootX: this.root.position.x, rootZ: this.root.position.z,
      exits, threat: th ? { x: th.x, z: th.z, r: th.r } : null, roads: this.graphs(), lots,
    });
    if (th) {
      th.fieldX = th.x;
      th.fieldZ = th.z;
    }
    this.building = f;
    ctx.tasks.cancel('exodus');
    ctx.tasks.enqueue('exodus', () => {
      if (this.building !== f) return true;
      const done = f.step(1.8);
      if (done) {
        this.field = f;
        this.building = null;
      }
      return done;
    }, 1);
  }

  private placeSirens(z0: ExodusZone): void {
    const pts: number[] = [];
    const R = this.root.position;
    const cand: { x: number; y: number; z: number; w: number }[] = [];
    for (const g of this.graphs()) {
      for (const n of g.nodes) {
        const x = n.p.x - R.x, z = n.p.z - R.z;
        if (!this.inside(z0, x, z)) continue;
        cand.push({ x, y: n.p.y, z, w: (n.edges?.length ?? 0) + (n.kind === 'intersection' ? 1 : 0) });
      }
    }
    cand.sort((a, b) => b.w - a.w);
    const want = Math.max(6, Math.min(16, EX.sirenPoles));
    let space = 300;
    while (pts.length / 3 < want && space > 80) {
      for (const c of cand) {
        if (pts.length / 3 >= want) break;
        let ok = true;
        for (let i = 0; i < pts.length; i += 3) if ((pts[i] - c.x) ** 2 + (pts[i + 2] - c.z) ** 2 < space * space) ok = false;
        // on the corner, off the carriageway
        if (ok) pts.push(c.x + 9, c.y, c.z + 9);
      }
      space *= 0.7;
    }
    if (pts.length === 0) {
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2;
        const x = z0.cx + Math.cos(a) * z0.hw * 0.6, z = z0.cz + Math.sin(a) * z0.hd * 0.6;
        let y = 0;
        try {
          y = this.ctx.world.groundHeightAt(x + R.x, z + R.z);
        } catch {
          /* streaming */
        }
        pts.push(x, y, z);
      }
    }
    this.sirens?.set(pts, this.t);
    this.sirenLocal.length = 0;
    for (let i = 0; i < pts.length; i += 3) this.sirenLocal.push(pts[i] + R.x, pts[i + 1] + 15, pts[i + 2] + R.z);
    this.ctx.audio.cineExodus?.sirens(this.sirenLocal);
  }

  private buildJams(): void {
    const jam = this.jam!;
    const total = this.ctx.quality.isMobile ? EX.jamCarsPhone : EX.jamCars;
    // exits sorted by size (findExits did): the main road out gets most of the cars, so it reaches the horizon
    const ex = this.exits.filter((e) => e.e.points.length >= 2);
    if (ex.length === 0) return;
    const rest = Math.max(0, ex.length - 2);
    const shares = ex.map((_, i) => (ex.length === 1 ? 1 : i === 0 ? 0.55 : i === 1 ? (rest ? 0.25 : 0.45) : 0.2 / rest));
    let k = 0;
    for (const e of ex) {
      const budget = Math.floor(total * shares[k]);
      k++;
      if (budget < 12) continue;
      const all = this.lanesOf(e.e, 'both');
      const out = this.lanesOf(e.e, 'one');
      // contraflow (every lane facing out) near the zone, then the outbound lanes far out
      const aLen = Math.min(600, (budget * 0.4 * 7.2) / all.length);
      const aCars = Math.round((aLen * all.length) / 7.2);
      const bCars = Math.max(0, budget - aCars);
      const bLen = out.length < all.length ? (bCars * 7.2) / out.length : (bCars * 7.2) / all.length;
      const want = Math.max(EX.jamMinM, Math.min(EX.jamMaxM, aLen + bLen));
      const pts = this.route(e, want);
      if (pts.length < 6) continue;
      const seed = this.seed + k * 131;
      if (out.length < all.length && want > aLen + 50) {
        jam.addLine(cutLine(pts, 0, aLen), all, aCars, seed, true);
        jam.addLine(cutLine(pts, aLen, want), out, bCars, seed + 1, true);
      } else jam.addLine(pts, all, budget, seed, true);
    }
  }

  private buildDoors(z0: ExodusZone): void {
    this.doors.length = 0;
    const R = this.root.position;
    let lots: { id: number; x: number; z: number; w: number; d: number; yaw: number; y: number }[] = [];
    try {
      lots = this.ctx.world.data.buildings;
    } catch {
      lots = [];
    }
    for (const b of lots) {
      const x = b.x - R.x, z = b.z - R.z;
      if (!this.inside(z0, x, z)) continue;
      const rng = Rng.from(CONFIG.game.seed, b.id + Math.round(this.ctx.origin.offset.x * 0.001), 991);
      const n = rng.int(0, EX.doorsPerLot);
      for (let k = 0; k < n; k++) {
        const face = rng.int(0, 3);
        const cs = Math.cos(b.yaw), sn = Math.sin(b.yaw);
        const ax = face < 2 ? (face === 0 ? 1 : -1) * (b.w / 2 + 1.6) : (rng.next() - 0.5) * b.w * 0.6;
        const az = face >= 2 ? (face === 2 ? 1 : -1) * (b.d / 2 + 1.6) : (rng.next() - 0.5) * b.d * 0.6;
        // lot frame → world (yaw about Y)
        const wx = x + ax * cs + az * sn, wz = z - ax * sn + az * cs;
        this.doors.push({ x: wx, z: wz, y: b.y, rate: EX.doorRateMin + rng.next() * (EX.doorRateMax - EX.doorRateMin), acc: rng.next() });
      }
    }
    if (this.doors.length < 40) {
      // towns / open country: people come out along the roads
      const rng = Rng.from(this.seed, 17);
      for (const g of this.graphs()) {
        for (const e of g.edges) {
          for (let i = 0; i < e.points.length; i += 3) {
            const p = e.points[i];
            const x = p.x - R.x, z = p.z - R.z;
            if (!this.inside(z0, x, z) || rng.next() > 0.35) continue;
            const side = rng.next() < 0.5 ? -1 : 1;
            const off = (e.width || 7) / 2 + 3;
            const q = e.points[Math.min(e.points.length - 1, i + 1)], q0 = e.points[Math.max(0, i - 1)];
            const tx = q.x - q0.x, tz = q.z - q0.z, tl = Math.max(1e-3, Math.sqrt(tx * tx + tz * tz));
            this.doors.push({ x: x + (-tz / tl) * off * side, z: z + (tx / tl) * off * side, y: p.y, rate: EX.doorRateMin, acc: rng.next() });
            if (this.doors.length > 600) break;
          }
        }
      }
    }
  }

  private buildRoofs(z0: ExodusZone): void {
    this.roofs.length = 0;
    const R = this.root.position;
    let lots: { x: number; z: number; w: number; d: number; h: number; y: number; yaw: number }[] = [];
    try {
      lots = this.ctx.world.data.buildings;
    } catch {
      lots = [];
    }
    const tall = lots.filter((b) => this.inside(z0, b.x - R.x, b.z - R.z) && b.h > 30 && b.w > 14 && b.d > 14).sort((a, b) => b.h - a.h);
    const n = Math.min(Math.max(2, Math.min(4, EX.roofs)), tall.length);
    for (let i = 0; i < n; i++) {
      const b = tall[i];
      this.roofs.push({ x: b.x - R.x, y: b.y + b.h, z: b.z - R.z, people: [], nextLift: EX.alertS + EX.pourS + 10 + i * 8, heli: null });
      (this.roofs[i] as Roof & { w: number; d: number; yaw: number }).w = b.w;
      (this.roofs[i] as Roof & { w: number; d: number; yaw: number }).d = b.d;
      (this.roofs[i] as Roof & { w: number; d: number; yaw: number }).yaw = b.yaw;
    }
  }

  // ─────────────────────────────── threats ───────────────────────────────

  /** ctx.features.exodus.threat: a threat at a LOCAL point (radius m, eta s). auto = from an event (Auto-evacuate). */
  onThreat(t: ExodusThreatInput, auto = false): string {
    this.stats.threats++;
    const x = this.rx(t.x), z = this.rz(t.z);
    const r = Math.max(150, t.radius ?? 1500);
    const eta = t.eta !== undefined && Number.isFinite(t.eta) ? t.eta : -1;
    const prev = this.threat;
    // the same live threat again (chaos event + its own event): keep what we know about it
    const same = prev && t.track && prev.track === t.track;
    const track: ThreatTrack | '' = t.track ?? (same ? prev.track : '');
    const trackId = t.trackId ?? (same ? prev.trackId : -1);
    const live = t.live ?? (same ? prev.live : null);
    this.threat = { x, z, r, eta, kind: t.kind ?? 'threat', fieldX: prev?.fieldX ?? Infinity, fieldZ: prev?.fieldZ ?? Infinity, track, trackId, live, sampledAt: this.t };
    if (eta > EX.lastStandEta) this.lastStandDone = false;
    if (this.phase === 'idle' || this.phase === 'clear') {
      if (auto && (!EX.autoEvacuate || this.autoCooldown > 0)) return 'exodus: threat noted (auto-evacuate is off)';
      // the zone nearest the threat
      const c = this.zoneCity();
      const dc = Math.max(0, Math.abs(x - c.cx) - c.hw) + Math.max(0, Math.abs(z - c.cz) - c.hd);
      let z0: ExodusZone;
      if (dc < 3000) z0 = c;
      else z0 = this.zoneTown() ?? this.zoneHere(t.x, t.z, Math.min(EX.hereRadius, r * 1.4));
      this.autoCooldown = 20;
      const rep = this.evacuate(z0);
      // the evacuation restarted: keep the threat (evacuate resets it)
      this.threat = { x, z, r, eta, kind: t.kind ?? 'threat', fieldX: x, fieldZ: z, track, trackId, live, sampledAt: this.t };
      this.buildField();
      if (eta > 0) {
        // the countdown compresses: alert and pour-out fit before the impact
        this.t = Math.max(0, EX.alertS + EX.pourS - eta * 0.8);
        if (this.t >= EX.alertS) this.startPour();
      }
      return rep + ` · away from the ${this.threat.kind}`;
    }
    // running: bend the field when the threat moved far enough
    const th = this.threat;
    if ((th.x - th.fieldX) ** 2 + (th.z - th.fieldZ) ** 2 > EX.rebuildMove * EX.rebuildMove) this.buildField();
    return `exodus: threat ${th.kind} at r ${Math.round(r)} m${eta > 0 ? `, impact in ${eta.toFixed(0)} s` : ''}${th.track ? ' (tracked live)' : ''}`;
  }

  /** The live threat's current LOCAL position into `out` (false = it's gone: tracking stops). */
  private sampleThreat(th: Threat, out: THREE.Vector3): boolean {
    const f = this.ctx.features;
    try {
      if (th.track === 'kaiju') {
        const k = f.kaiju;
        return !!k && k.live && k.aim(out) !== null;
      }
      if (th.track === 'ufo') {
        if (!f.ufo?.live || !th.live) return false;
        out.copy(th.live);
        return true;
      }
      if (th.track === 'tornado') {
        const tw = f.tornado;
        if (!tw || tw.count === 0) return false;
        if (th.trackId >= 0 && tw.positionOf(th.trackId, out)) return true;
        // the nearest live funnel to where it was
        const R = this.root.position, o = this.ctx.origin.offset;
        const ax = th.x + R.x + o.x, az = th.z + R.z + o.z;
        let best = -1, bd = Infinity;
        for (const st of tw.status()) {
          if (st.state === 'ropeout') continue;
          const d = (st.x - ax) * (st.x - ax) + (st.z - az) * (st.z - az);
          if (d < bd) {
            bd = d;
            best = st.id;
          }
        }
        th.trackId = best;
        return best >= 0 && tw.positionOf(best, out) !== null;
      }
    } catch {
      /* the threat's feature is off */
    }
    return false;
  }

  /** Every EX.trackS s: the live threat moved → the threat point follows, the field bends past rebuildMove. */
  private trackThreat(): void {
    const th = this.threat;
    if (!th || !th.track || this.t - th.sampledAt < EX.trackS) return;
    th.sampledAt = this.t;
    if (!this.sampleThreat(th, _v)) {
      th.track = '';
      th.live = null;
      return;
    }
    th.x = this.rx(_v.x);
    th.z = this.rz(_v.z);
    if (this.phase !== 'clear' && (th.x - th.fieldX) ** 2 + (th.z - th.fieldZ) ** 2 > EX.rebuildMove * EX.rebuildMove) this.buildField();
  }

  /** A live threat's own event says it's over (kaiju down, UFO wrecked, tornado roped out): stop following it. */
  private untrack(track: ThreatTrack, id = -1): void {
    const th = this.threat;
    if (!th || th.track !== track) return;
    if (track === 'tornado' && id >= 0 && th.trackId >= 0 && th.trackId !== id) return;
    th.track = '';
    th.live = null;
  }

  /** The last stand now (command): a threat 700 m ahead of you, 10 s out. */
  forceLastStand(): string {
    const h = this.player();
    const fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);
    const fresh = this.phase === 'idle';
    if (fresh) this.evacuate();
    const rep = this.onThreat({ x: h.position.x + fx * 700, z: h.position.z + fz * 700, radius: 1200, eta: EX.lastStandEta, kind: 'something' });
    if (fresh || (this.walkers?.live ?? 0) < 200) {
      // straight to the streets: the pour-out starts and a crowd is already out between you and it
      this.t = Math.max(this.t, EX.alertS);
      this.startPour();
      this.burst(this.rx(h.position.x + fx * 350), this.rz(h.position.z + fz * 350), 500, this.ctx.quality.isMobile ? 150 : 500);
    }
    this.lastStandDone = false;
    this.runLastStand();
    return rep + ' · the last stand: everyone near it turns and films';
  }

  private runLastStand(): void {
    const th = this.threat, w = this.walkers;
    if (!th || !w || this.lastStandDone) return;
    this.lastStandDone = true;
    this.holdGrace = 0;
    const cap = EX.lastStandPeople;
    let R = th.r * 1.2;
    const n = w.slots();
    // shrink the radius until about `cap` people are inside, nearest first
    for (let pass = 0; pass < 5; pass++) {
      let c = 0;
      for (let i = 0; i < n; i++) {
        if (!w.alive(i)) continue;
        const dx = w.px(i) - th.x, dz = w.pz(i) - th.z;
        if (dx * dx + dz * dz < R * R) c++;
      }
      if (c <= cap * 1.4) break;
      R *= 0.72;
    }
    let made = 0;
    for (let i = 0; i < n && made < cap; i++) {
      if (!w.alive(i)) continue;
      const k = w.kind[i];
      if (k === WK.board || k === WK.dive) continue;
      const x = w.px(i), z = w.pz(i);
      const dx = th.x - x, dz = th.z - z;
      if (dx * dx + dz * dz > R * R) continue;
      w.stand(i, Math.atan2(dx, dz), WM.film);
      w.kind[i] = WK.last;
      made++;
    }
    this.stats.lastStand += made;
    this.lastStandUntil = this.t + Math.max(3, th.eta > 0 ? th.eta + 3 : 12);
    const ctx = this.ctx;
    const tl = _v.set(th.x + this.root.position.x, 0, th.z + this.root.position.z);
    try {
      tl.y = ctx.world.groundHeightAt(tl.x, tl.z);
    } catch {
      /* streaming */
    }
    try {
      ctx.npcs.film?.(tl, true, 0, th.r * 1.5, 0.9);
    } catch {
      /* C04 */
    }
    try {
      ctx.features.director?.request({ position: tl.clone(), kind: 'exodus.laststand', predictedAt: Math.max(1.5, th.eta), radius: th.r * 0.5, duration: 6, score: 3 });
    } catch {
      /* director */
    }
    this.banner.show(`Impact in ${Math.max(1, Math.round(th.eta > 0 ? th.eta : 10))} seconds`, 'Take shelter immediately.', 4000, this.realT);
    ctx.audio.cineExodus?.phoneAlert();
    // F14: the soundtrack drops to one sustained string note until the impact (its slam cuts it)
    this.holdMusic(true);
    ctx.events.emit('vibrate', { pattern: [600, 150, 600] });
    ctx.events.emit('toast', { text: `📱 The last stand: ${made} people stop, turn and film it`, ms: 2600 });
  }

  /** F14's last-stand string note (ctx.audio.music.holdNote), owner 'exodus'. */
  private holdMusic(on: boolean): void {
    if (this.musicHeld === on) return;
    this.musicHeld = on;
    try {
      this.ctx.audio.music?.holdNote(NAME_HOLD, on);
    } catch {
      /* F14 optional */
    }
  }
  private musicHeld = false;

  // ─────────────────────────────── all clear ───────────────────────────────
  allClear(): string {
    if (this.phase === 'idle') {
      if (this.jam && this.jam.lines.length) {
        this.jam.unwind();
        return 'exodus: the jams unwind';
      }
      return 'exodus: nothing to clear';
    }
    if (this.phase === 'clear') return 'exodus: already clearing';
    this.phase = 'clear';
    this.clearAt = this.t;
    this.threat = null;
    this.holdMusic(false);
    this.sirens?.sink(this.t);
    this.ctx.audio.cineExodus?.sirens(null);
    this.jam?.unwind();
    const w = this.walkers!;
    const n = w.slots();
    for (let i = 0; i < n; i++) {
      if (!w.alive(i)) continue;
      const k = w.kind[i];
      if (k === WK.flee || k === WK.stand || k === WK.last || k === WK.jam) {
        w.kind[i] = WK.back;
        w.until[i] = this.t + 20 + Math.random() * 25;
      }
    }
    for (const r of this.roofs) {
      r.heli?.despawn();
      r.heli = null;
    }
    this.banner.show('All clear', 'The emergency is over. You may return home.', 4500, this.realT);
    this.ctx.audio.cineExodus?.phoneAlert();
    this.ctx.events.emit('toast', { text: '✅ All clear: the sirens wind down, people slowly walk back', ms: 2600 });
    return 'exodus: all clear (sirens wind down, people walk back, the jam unwinds over 60 s; wrecks stay)';
  }

  /** Everything gone now (dispose / restart). keepWrecks: the jam's wrecks stay. */
  private reset(keepWrecks: boolean): void {
    this.ctx.tasks.cancel('exodus');
    this.building = null;
    this.field = null;
    this.proxies?.clear();
    this.walkers?.clear();
    this.papers?.clear();
    if (keepWrecks) this.jam?.clearNonWrecks();
    else this.jam?.clear();
    this.sirens?.clear();
    this.ctx.audio.cineExodus?.sirens(null);
    for (const r of this.roofs) r.heli?.despawn();
    this.roofs.length = 0;
    this.roofIds.length = 0;
    this.buses.length = 0;
    this.doors.length = 0;
    this.phase = 'idle';
    this.zone = null;
    this.threat = null;
    this.standaloneJams = 0;
    this.holdMusic(false);
    this.lastStandUntil = -1;
  }

  // ─────────────────────────────── standalone jams ───────────────────────────────

  /** A traffic jam on the road nearest a LOCAL point: lengthM m, both directions or one. */
  jamAt(x: number, z: number, lengthM: number, dirs: 'one' | 'both'): string {
    if (!this.jam) return 'error: exodus is not ready';
    if (this.standaloneJams >= 2 && this.phase === 'idle') {
      this.jam.clearNonWrecks();
      this.standaloneJams = 0;
    }
    const R = this.root.position;
    const px = x - R.x, pz = z - R.z;
    let best: { g: RoadGraph; e: RoadEdge; seg: number } | null = null, bd = Infinity;
    for (const g of this.graphs())
      for (const e of g.edges) {
        const P = e.points;
        for (let i = 0; i + 1 < P.length; i++) {
          const mx = (P[i].x + P[i + 1].x) / 2 - R.x, mz = (P[i].z + P[i + 1].z) / 2 - R.z;
          const d = (mx - px) * (mx - px) + (mz - pz) * (mz - pz);
          if (d < bd) {
            bd = d;
            best = { g, e, seg: i };
          }
        }
      }
    if (!best || bd > 600 * 600) return 'error: no road within 600 m';
    const L = Math.max(200, Math.min(5000, lengthM));
    const P = best.e.points;
    const sx = P[best.seg].x - R.x, sz = P[best.seg].z - R.z;
    const fw: Exit = { x: sx, z: sz, g: best.g, e: best.e, seg: best.seg, dir: 1, lanes: best.e.lanes || 2 };
    const total = Math.round((this.ctx.quality.isMobile ? EX.jamCarsPhone : EX.jamCars) * 0.5);
    const lanes = this.lanesOf(best.e, 'one');
    let n = 0;
    const seed = this.seed + 7 + this.standaloneJams * 977;
    const a = this.route(fw, L);
    if (a.length >= 6) n += this.jam.addLine(a, lanes, dirs === 'both' ? total / 2 : total, seed, false);
    if (dirs === 'both' && !best.e.oneWay) {
      const bk: Exit = { x: P[best.seg + 1].x - R.x, z: P[best.seg + 1].z - R.z, g: best.g, e: best.e, seg: best.seg, dir: -1, lanes: fw.lanes };
      const b = this.route(bk, L);
      if (b.length >= 6) n += this.jam.addLine(b, lanes, total / 2, seed + 1, false);
    }
    this.standaloneJams++;
    this.spawnJamWalkers(Math.round((this.ctx.quality.isMobile ? EX.jamWalkersPhone : EX.jamWalkers) * 0.4), false);
    return `exodus jam: ${n} cars over ${(L / 1000).toFixed(1)} km (${dirs === 'both' ? 'both directions' : 'one direction'}) · drive into it`;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  uiUpdate(realDt: number): void {
    this.realT += realDt;
    this.banner.update(this.realT);
  }

  /** R04's live traffic would drive straight through the static jam: it pauses while jam lines exist. */
  private syncTraffic(): void {
    const tr = this.ctx.features.traffic as { density?: string; setDensity?(d: string): void } | undefined;
    if (!tr?.setDensity) return;
    const want = (this.jam?.lines.length ?? 0) > 0 && !this.jam!.unwinding;
    try {
      if (want && this.trafficWas === null) {
        this.trafficWas = tr.density ?? 'normal';
        if (this.trafficWas !== 'off') tr.setDensity('off');
      } else if (!want && this.trafficWas !== null) {
        if (tr.density === 'off' && this.trafficWas !== 'off') tr.setDensity(this.trafficWas);
        this.trafficWas = null;
      }
    } catch {
      /* R04 optional */
    }
  }

  update(dt: number): void {
    const w = this.walkers, jam = this.jam;
    if (!w || !jam) return;
    if ((this.frameN = (this.frameN + 1) % 30) === 0) this.syncTraffic();
    if (this.autoCooldown > 0) this.autoCooldown -= dt;
    const ctx = this.ctx;
    const h = this.player();
    const R = this.root.position;
    const px = h.position.x - R.x, pz = h.position.z - R.z;
    const cam = ctx.engine.camera.position;
    _t.set(cam.x - R.x, cam.y - R.y, cam.z - R.z);
    if (this.phase !== 'idle') {
      this.tickPhases(dt);
      this.trackThreat();
    }
    w.update(dt, EX.refreshS, this);
    this.proxies?.update(dt, _t.x, _t.z);
    if (this.papers) {
      // the emptied city: papers blow down the streets once the crowd has gone (camera down in the zone)
      if (this.frameN === 15) {
        try {
          this.camAgl = cam.y - ctx.world.groundHeightAt(cam.x, cam.z);
        } catch {
          /* streaming */
        }
      }
      const z0 = this.zone;
      const late = (this.phase === 'exodus' && this.t > EX.alertS + EX.pourS + 8) || (this.phase === 'clear' && this.t - this.clearAt < 25);
      const on = late && !!z0 && this.camAgl < 160 && this.inside(z0, _t.x, _t.z);
      this.papers.update(dt, on, _t, h.velocity.x, h.velocity.z, px, h.position.y - R.y, pz);
    }
    jam.update(dt, _t);
    this.sirens?.update(this.t);
    this.updateBuses(dt);
    // the player ploughs into the jam / the crowd
    const vx = h.velocity.x, vz = h.velocity.z;
    const sp = Math.sqrt(vx * vx + vz * vz);
    const mode = ctx.game.mode as string;
    const foot = mode === 'foot';
    if (sp > (foot ? 7 : 1.5) && !(mode === 'plane' && h.agl > 6)) {
      const rad = mode === 'car' ? 1.8 + sp * 0.05 : foot ? 0.8 : 3 + sp * 0.06;
      jam.touch(px, pz, rad, vx, vz, sp, false);
      this.touchBuses(px, pz, rad + 4, vx, vz, sp);
    }
    if (sp > 6 && w.live > 0) this.dodge(px, pz, vx, vz, sp, h.position.y - R.y);
    this.sounds(dt, _t);
    // chip
    if (this.chip && this.phase !== 'idle') {
      const th = this.threat;
      const lbl = th && th.eta > 0 ? `EXODUS ${Math.floor(th.eta / 60)}:${String(Math.floor(th.eta % 60)).padStart(2, '0')}` : this.phase === 'clear' ? 'ALL CLEAR' : 'EXODUS';
      if (lbl !== this.chipLbl) {
        this.chipLbl = lbl;
        this.chip.setLabel(lbl);
      }
    }
  }
  private chipLbl = '';
  private holdGrace = 0;
  private frameN = 0;

  private tickPhases(dt: number): void {
    this.t += dt;
    const th = this.threat;
    if (th && th.eta > 0) {
      th.eta -= dt;
      if (th.eta <= EX.lastStandEta && !this.lastStandDone) this.runLastStand();
      if (th.eta <= 0) {
        th.eta = 0;
        // the impact is due: the held note lets go a beat later if no slam took it
        if (this.musicHeld && ++this.holdGrace > 20) this.holdMusic(false);
      }
    }
    if (this.lastStandUntil > 0 && this.t > this.lastStandUntil) {
      this.lastStandUntil = -1;
      this.holdMusic(false);
      const w = this.walkers!;
      const n = w.slots();
      for (let i = 0; i < n; i++) if (w.alive(i) && w.kind[i] === WK.last) w.kind[i] = WK.flee;
      if (th && th.eta === 0) th.eta = -1;
    }
    if (this.phase === 'alert' && this.t >= EX.alertS) this.startPour();
    if (this.phase === 'pour' && this.t >= EX.alertS + EX.pourS) this.startExodus();
    if (this.phase === 'pour' || this.phase === 'exodus') this.spawnFromDoors(dt);
    if ((this.phase === 'pour' || this.phase === 'exodus') && this.t >= this.scareAt) this.scareSome();
    if (this.phase === 'exodus') this.updateRoofs();
    if (this.phase === 'clear' && this.t - this.clearAt > EX.unwindS + 5) {
      this.phase = 'idle';
      this.sirens?.clear();
      this.zone = null;
    }
  }

  private startPour(): void {
    if (this.phase !== 'alert') return;
    this.phase = 'pour';
    this.scareAt = this.t;
    const z0 = this.zone;
    if (!z0) return;
    this.spawnJamWalkers(this.ctx.quality.isMobile ? EX.jamWalkersPhone : EX.jamWalkers, true);
    // rooftop groups gather and wave
    const w = this.walkers!;
    for (let ri = 0; ri < this.roofs.length; ri++) {
      const r = this.roofs[ri] as Roof & { w: number; d: number; yaw: number };
      const rng = Rng.from(this.seed, 300 + ri);
      for (let k = 0; k < EX.roofPeople; k++) {
        const ax = (rng.next() - 0.5) * (r.w - 4) * 0.7, az = (rng.next() - 0.5) * (r.d - 4) * 0.7;
        const cs = Math.cos(r.yaw), sn = Math.sin(r.yaw);
        const i = w.spawn(WK.roof, r.x + ax * cs + az * sn, r.y, r.z - ax * sn + az * cs, 0, rng.next() * 100, 0.4);
        if (i < 0) break;
        w.stand(i, rng.next() * 6.28, WM.wave);
        w.link[i] = -1;
        w.until[i] = ri;
        r.people.push(i);
      }
    }
  }

  private startExodus(): void {
    this.phase = 'exodus';
    this.spawnBuses();
    // R06: a roadblock on the inbound side (if the police lane exposes one)
    try {
      const pol = this.ctx.features.police as { roadblock?(ahead?: number): string } | undefined;
      pol?.roadblock?.(400);
      const z0 = this.zone;
      const dp = this.ctx.features.police as { dispatch?(at: THREE.Vector3, what?: 'all' | 'fire' | 'ambulance'): string } | undefined;
      if (z0 && dp?.dispatch) {
        const c = new THREE.Vector3(z0.cx + this.root.position.x, 0, z0.cz + this.root.position.z);
        c.y = this.ctx.world.groundHeightAt(c.x, c.z);
        dp.dispatch(c, 'all');
      }
    } catch {
      /* optional */
    }
    // P05: a helicopter over each rooftop group
    const sp = registry.spawnable('heli.atlas') ?? registry.spawnables().find((s) => s.id.startsWith('heli.'));
    const maxHeli = this.ctx.quality.isMobile ? 1 : 2;
    if (sp) {
      for (let i = 0; i < Math.min(maxHeli, this.roofs.length); i++) {
        const r = this.roofs[i];
        try {
          r.heli = sp.spawn({ position: new THREE.Vector3(r.x + this.root.position.x + 6, r.y + 26, r.z + this.root.position.z), yaw: Math.random() * 6.28, how: 'sky' }, this.ctx);
        } catch {
          r.heli = null;
        }
      }
    }
  }

  private scareSome(): void {
    const z0 = this.zone;
    if (!z0) return;
    this.scareAt = this.t + 6;
    const R = this.root.position;
    const n = 3;
    for (let k = 0; k < n; k++) {
      const a = Math.random() * 6.28, d = Math.random() * 0.8;
      _v.set(z0.cx + Math.cos(a) * z0.hw * d + R.x, 0, z0.cz + Math.sin(a) * z0.hd * d + R.z);
      try {
        _v.y = this.ctx.world.groundHeightAt(_v.x, _v.z);
        this.ctx.npcs.scare?.(_v, 260);
      } catch {
        /* C04 optional */
      }
    }
  }

  private spawnFromDoors(dt: number): void {
    const w = this.walkers!;
    const doors = this.doors;
    if (doors.length === 0 || w.freeSlots < 40) return;
    // the pour fades over a minute after the exodus starts (the streets empty, stragglers remain)
    const k = this.phase === 'pour' ? 1 : Math.max(0, 1 - (this.t - EX.alertS - EX.pourS) / 70);
    if (k <= 0) return;
    const cam = _t;
    const maxPerFrame = 40;
    let made = 0;
    this.spawnAcc += dt;
    // a rolling window of the doors nearest the camera: ~160 checked per frame
    const N = doors.length;
    const per = Math.min(N, 160);
    for (let c = 0; c < per && made < maxPerFrame; c++) {
      const di = (this.doorCursor = (this.doorCursor + 1) % N);
      const d = doors[di];
      const dx = d.x - cam.x, dz = d.z - cam.z;
      const near = dx * dx + dz * dz < 900 * 900;
      d.acc += d.rate * k * (N / per) * dt * (near ? 1 : 0.25);
      while (d.acc >= 1 && made < maxPerFrame) {
        d.acc -= 1;
        const seed = Math.random() * 1000;
        const i = w.spawn(WK.flee, d.x + (Math.random() - 0.5) * 1.5, d.y, d.z + (Math.random() - 0.5) * 1.5, EX.runMin + Math.random() * (EX.runMax - EX.runMin), seed);
        if (i < 0) return;
        this.stats.spawned++;
        made++;
      }
    }
  }
  private doorCursor = 0;

  /** n people out of the doors within rad of a root-space point at once (forced last stand). */
  private burst(x: number, z: number, rad: number, n: number): void {
    const w = this.walkers!;
    let made = 0;
    const near = this.doors.filter((d) => (d.x - x) ** 2 + (d.z - z) ** 2 < rad * rad);
    const src = near.length ? near : this.doors;
    for (let k = 0; k < n * 2 && made < n && src.length; k++) {
      const d = src[Math.floor(Math.random() * src.length)];
      const i = w.spawn(WK.flee, d.x + (Math.random() - 0.5) * 6, d.y, d.z + (Math.random() - 0.5) * 6, EX.runMin + Math.random() * (EX.runMax - EX.runMin), Math.random() * 1000, 0);
      if (i < 0) break;
      made++;
      this.stats.spawned++;
    }
  }

  private spawnJamWalkers(n: number, evac: boolean): void {
    const w = this.walkers!, jam = this.jam!;
    const lines = jam.lines.filter((l) => l.evac === evac || !evac);
    if (lines.length === 0) return;
    let made = 0;
    for (let k = 0; k < n * 2 && made < n; k++) {
      const li = jam.lines.indexOf(lines[k % lines.length]);
      const line = jam.lines[li];
      if (line.lanes.length < 1) continue;
      // nearer the zone end is busier
      const s = Math.pow(Math.random(), 1.6) * line.len * 0.85;
      // between two lanes (or beside the outer one)
      const lanes = line.lanes;
      const a = Math.floor(Math.random() * (lanes.length + 1));
      const lw = lanes.length > 1 ? Math.abs(lanes[1] - lanes[0]) : 3.5;
      const lat = a === 0 ? lanes[0] - lw / 2 : a === lanes.length ? lanes[lanes.length - 1] + lw / 2 : (lanes[a - 1] + lanes[a]) / 2;
      jam.sample(line, s, _v, _v2);
      _v2.crossVectors(UP, _v2).normalize(); // left
      const x = _v.x - _v2.x * lat, z = _v.z - _v2.z * lat;
      const i = w.spawn(WK.jam, x, _v.y, z, 1.1 + Math.random() * 0.9, Math.random() * 1000);
      if (i < 0) break;
      w.link[i] = li;
      w.s[i] = s;
      w.lat[i] = lat;
      made++;
    }
    // people standing on the roofs of abandoned cars
    let roofers = 0;
    const want = this.ctx.quality.isMobile ? 12 : 40;
    for (let r = 0; r < jam.n && roofers < want; r++) {
      if (jam.state[r] !== 1 || !(jam.flags[r] & JF.still) || jam.flags[r] & (JF.roof | JF.wreck)) continue;
      if (Math.random() > 0.08) continue;
      jam.matrixOf(r, _m);
      const T = jam.typeDims(r);
      const e = _m.elements;
      const i = w.spawn(WK.roof, e[12], e[13] + T.hgt, e[14], 0, Math.random() * 1000);
      if (i < 0) break;
      w.stand(i, Math.atan2(e[8], e[10]) + (Math.random() - 0.5), Math.random() < 0.5 ? WM.film : WM.wave);
      w.link[i] = r;
      w.until[i] = -1;
      this.roofIds.push(i);
      roofers++;
    }
  }

  // ─────────────────────────────── walkers ───────────────────────────────

  /** WalkerSteer: one walker, every refreshS. */
  steer(w: Walkers, i: number): void {
    const k = w.kind[i];
    const t = this.t;
    if (k === WK.roof || k === WK.board || k === WK.lift) return;
    if (k === WK.last) return;
    const x = w.px(i), z = w.pz(i);
    if (k === WK.dive) {
      if (w.t >= w.until[i]) {
        w.kind[i] = WK.flee;
        w.move(i, 0, 0, undefined, WM.look);
      }
      return;
    }
    if (k === WK.jam) {
      const line = this.jam!.lines[w.link[i]];
      if (!line) {
        w.fade(i, 0.5);
        return;
      }
      const ahead = w.s[i] + w.speed[i] * EX.refreshS * 1.6;
      if (ahead > line.len) {
        w.fade(i, 0.6);
        this.stats.exited++;
        return;
      }
      w.s[i] += w.speed[i] * EX.refreshS;
      this.jam!.sample(line, ahead, _v, _v2);
      _v2.crossVectors(UP, _v2).normalize();
      const tx = _v.x - _v2.x * w.lat[i], tz = _v.z - _v2.z * w.lat[i];
      const T = EX.refreshS * 1.6;
      w.move(i, (tx - x) / T, (tz - z) / T, _v.y);
      return;
    }
    if (k === WK.back) {
      if (t > w.until[i]) {
        w.fade(i, 1.2);
        return;
      }
      const f = this.field;
      if (f && f.sample(x, z, _dir) === 0) w.move(i, -_dir.x * EX.walkBack, -_dir.z * EX.walkBack, f.heightAt(x, z, w.py(i)));
      else w.move(i, 0, 0, undefined, WM.look);
      return;
    }
    // flee (and the alert's phone look)
    if (this.phase === 'alert') {
      w.stand(i, w.C[i * 4], WM.look);
      return;
    }
    // a waiting bus nearby: board it
    for (const b of this.buses) {
      if (!b.alive || b.wait <= 0) continue;
      const dx = b.x - x, dz = b.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < 2.5 * 2.5) {
        w.kind[i] = WK.board;
        w.fade(i, 0.35);
        b.boarded++;
        this.stats.boarded++;
        return;
      }
      if (d2 < 30 * 30) {
        const d = Math.sqrt(d2);
        w.move(i, (dx / d) * w.speed[i], (dz / d) * w.speed[i]);
        return;
      }
    }
    const f = this.field;
    const sp = w.speed[i];
    if (!f) {
      // no field yet: run away from the threat / the zone centre
      const z0 = this.zone;
      const cx = this.threat?.x ?? z0?.cx ?? x, cz = this.threat?.z ?? z0?.cz ?? z;
      const dx = x - cx, dz = z - cz, d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      w.move(i, (dx / d) * sp, (dz / d) * sp);
      return;
    }
    const code = f.sample(x, z, _dir);
    if (code === 1) {
      // reached an exit: walk on down the jam, or leave
      const li = this.nearestLine(x, z);
      if (li >= 0) {
        const line = this.jam!.lines[li];
        w.kind[i] = WK.jam;
        w.link[i] = li;
        w.s[i] = 0;
        const lanes = line.lanes;
        const a = Math.floor(Math.random() * (lanes.length + 1));
        const lw = lanes.length > 1 ? Math.abs(lanes[1] - lanes[0]) : 3.5;
        w.lat[i] = a === 0 ? lanes[0] - lw / 2 : a === lanes.length ? lanes[lanes.length - 1] + lw / 2 : (lanes[a - 1] + lanes[a]) / 2;
        w.speed[i] = Math.min(sp, 1.8);
      } else {
        w.fade(i, 0.8);
        this.stats.exited++;
      }
      return;
    }
    if (code === 2) {
      const z0 = this.zone;
      const dx = x - (z0?.cx ?? 0), dz = z - (z0?.cz ?? 0), d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      if (w.until[i] === 0) w.until[i] = t + 25;
      else if (t > w.until[i]) {
        w.fade(i, 1);
        return;
      }
      w.move(i, (dx / d) * sp, (dz / d) * sp);
      return;
    }
    // the river: the field's direction + a personal sway (keeps the flow wide)
    const sd = w.B[i * 4 + 3];
    const sway = Math.sin(t * 0.7 + sd) * 0.35;
    let vx = _dir.x - _dir.z * sway, vz = _dir.z + _dir.x * sway;
    // close to a live threat (the field lags it by up to rebuildMove): bolt straight away from where it is NOW
    const th = this.threat;
    if (th && th.track) {
      const ax = x - th.x, az = z - th.z;
      const near = th.r * 0.45 + EX.rebuildMove;
      const d2 = ax * ax + az * az;
      if (d2 < near * near) {
        const d = Math.max(1, Math.sqrt(d2));
        const k = 2.2 * (1 - d / near);
        vx += (ax / d) * k;
        vz += (az / d) * k;
      }
    }
    const L = Math.max(0.2, Math.sqrt(vx * vx + vz * vz));
    w.move(i, (vx / L) * sp, (vz / L) * sp, f.heightAt(x, z, w.py(i)));
  }

  private nearestLine(x: number, z: number): number {
    const jam = this.jam!;
    let best = -1, bd = 60 * 60;
    for (let li = 0; li < jam.lines.length; li++) {
      const l = jam.lines[li];
      if (!l.evac) continue;
      const dx = l.pts[0] - x, dz = l.pts[2] - z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = li;
      }
    }
    return best;
  }

  /** You come through at speed: people in front dive aside, the ones you hit fly. */
  private dodge(px: number, pz: number, vx: number, vz: number, sp: number, py: number): void {
    const w = this.walkers!;
    const n = w.slots();
    const fx = vx / sp, fz = vz / sp;
    const reach = 6 + sp * 0.6;
    let rag = 0;
    for (let i = 0; i < n; i++) {
      if (w.kind[i] === 255 || w.kind[i] === WK.dive || w.kind[i] === WK.board) continue;
      const dx = w.px(i) - px, dz = w.pz(i) - pz;
      const along = dx * fx + dz * fz;
      if (along < -1.5 || along > reach) continue;
      const lat = -dx * fz + dz * fx;
      if (Math.abs(lat) > 3.2) continue;
      if (Math.abs(w.py(i) - py) > 4 && w.kind[i] !== WK.roof) continue;
      if (along < 2.2 && Math.abs(lat) < 1.4) {
        // hit
        if (rag < 6 && this.ragdoll(i, vx * 0.8, Math.min(9, sp * 0.35) + 2, vz * 0.8, 'car')) rag++;
        else w.kill(i);
        continue;
      }
      if (w.kind[i] === WK.roof || w.kind[i] === WK.lift) continue;
      // dive to the near side
      const side = lat >= 0 ? 1 : -1;
      const dsp = 4.5;
      w.kind[i] = WK.dive;
      w.until[i] = w.t + 0.9;
      w.move(i, -fz * side * dsp + fx * 1.2, fx * side * dsp + fz * 1.2, undefined, WM.dive);
      this.stats.dived++;
    }
  }

  /** A walker becomes a C03 ragdoll (LOCAL velocity). False = no ragdolls. */
  private ragdoll(i: number, vx: number, vy: number, vz: number, src: 'car' | 'blast'): boolean {
    const rd = this.ctx.ragdolls;
    const w = this.walkers!;
    if (!rd) return false;
    const R = this.root.position;
    try {
      const id = rd.launch({
        look: 'random', seed: Math.floor(w.B[i * 4 + 3] * 1000),
        from: { x: w.px(i) + R.x, y: w.py(i) + R.y, z: w.pz(i) + R.z, yaw: Math.atan2(vx, vz) },
        velocity: { x: vx, y: vy, z: vz }, source: src, conscious: true,
      });
      if (id < 0) return false;
    } catch {
      return false;
    }
    w.kill(i);
    this.stats.ragdolls++;
    return true;
  }

  // ─────────────────────────────── hits ───────────────────────────────

  private onHit(pos: THREE.Vector3, radius: number, impulse: number, legacy: boolean): void {
    if (!this.jam || !this.walkers) return;
    const x = this.rx(pos.x), z = this.rz(pos.z);
    const now = this.jam.t;
    if (legacy && now - this.lastHit.t < 0.25 && (x - this.lastHit.x) ** 2 + (z - this.lastHit.z) ** 2 < 100) return;
    if (!legacy) {
      this.lastHit.x = x;
      this.lastHit.z = z;
      this.lastHit.t = now;
    }
    if (!(radius > 0.5)) return;
    const strength = Math.min(45, Math.max(6, radius * 1.6 + Math.sqrt(Math.max(0, impulse)) * 0.02));
    this.jam.blast(x, pos.y - this.root.position.y, z, radius * 1.3, strength);
    this.papers?.blast(x, z, radius);
    // people within reach fly, the rest run
    const w = this.walkers;
    const n = w.slots();
    const r2 = radius * radius;
    let rag = 0;
    for (let i = 0; i < n; i++) {
      if (!w.alive(i)) continue;
      const dx = w.px(i) - x, dz = w.pz(i) - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2 * 9) continue;
      const d = Math.sqrt(d2) || 1;
      if (d2 < r2) {
        const k = 1 - d / radius;
        if (rag < 10 && this.ragdoll(i, (dx / d) * strength * k, strength * 0.5 * k + 3, (dz / d) * strength * k, 'blast')) rag++;
        else w.kill(i);
      } else if (w.kind[i] === WK.flee || w.kind[i] === WK.jam || w.kind[i] === WK.back) {
        w.kind[i] = WK.dive;
        w.until[i] = w.t + 0.9;
        w.move(i, (dx / d) * 4.5, (dz / d) * 4.5, undefined, WM.dive);
      }
    }
    // buses in the blast join the jam as bodies
    for (const b of this.buses) {
      if (!b.alive) continue;
      const dx = b.x - x, dz = b.z - z;
      if (dx * dx + dz * dz < r2 * 1.7) this.busToBody(b, (dx / Math.max(1, Math.sqrt(dx * dx + dz * dz))) * strength, strength * 0.4, (dz / Math.max(1, Math.sqrt(dx * dx + dz * dz))) * strength, strength);
    }
  }

  private onPromote(r: number, speed: number): void {
    const w = this.walkers!;
    const jam = this.jam!;
    // the people on its roof: thrown / jump off
    for (let k = this.roofIds.length - 1; k >= 0; k--) {
      const i = this.roofIds[k];
      if (!w.alive(i) || w.kind[i] !== WK.roof || w.link[i] !== r) continue;
      this.roofIds.splice(k, 1);
      jam.matrixOf(r, _m);
      if (speed > 6) this.ragdoll(i, (Math.random() - 0.5) * 4 + this.ho.velocity.x * 0.5, 4 + speed * 0.2, (Math.random() - 0.5) * 4 + this.ho.velocity.z * 0.5, 'car');
      else {
        w.kind[i] = WK.flee;
        w.place(i, w.px(i) + 1.8, jam.M[r * 16 + 13], w.pz(i));
      }
    }
    if (Math.random() < EX.alarmChance) {
      jam.matrixOf(r, _m);
      _v.set(_m.elements[12] + this.root.position.x, _m.elements[13] + 1, _m.elements[14] + this.root.position.z);
      this.ctx.audio.cineExodus?.chirp(_v);
    }
  }

  private onHardHit(x: number, y: number, z: number, speed: number): void {
    this.jam?.alarm(x, z);
    _v.set(x + this.root.position.x, y + this.root.position.y, z + this.root.position.z);
    this.ctx.audio.cineExodus?.alarm(_v);
    void speed;
  }

  // ─────────────────────────────── buses ───────────────────────────────

  private spawnBuses(): void {
    const z0 = this.zone;
    const city = this.graphs()[0];
    if (!z0 || !city || !this.busMesh) return;
    const R = this.root.position;
    const rng = Rng.from(this.seed, 55);
    // adjacency of the city graph
    const nodeById = new Map<number, (typeof city.nodes)[number]>();
    for (const n of city.nodes) nodeById.set(n.id, n);
    const edgeById = new Map<number, RoadEdge>();
    for (const e of city.edges) edgeById.set(e.id, e);
    const exitNodes = new Set<number>();
    for (const ex of this.exits) if (ex.g === city) exitNodes.add(ex.dir > 0 ? ex.e.a : ex.e.b);
    if (exitNodes.size === 0) return;
    const inside = city.nodes.filter((n) => this.inside(z0, n.p.x - R.x, n.p.z - R.z) && n.edges.length >= 2);
    const want = Math.min(16, Math.max(8, EX.buses));
    for (let b = 0; b < want && inside.length; b++) {
      const start = inside[rng.int(0, inside.length - 1)];
      // BFS to the nearest exit node
      const prev = new Map<number, { n: number; e: number }>();
      const q = [start.id];
      prev.set(start.id, { n: -1, e: -1 });
      let goal = -1;
      for (let qi = 0; qi < q.length && goal < 0; qi++) {
        const nid = q[qi];
        if (exitNodes.has(nid)) {
          goal = nid;
          break;
        }
        const node = nodeById.get(nid);
        if (!node) continue;
        for (const eid of node.edges) {
          const e = edgeById.get(eid);
          if (!e) continue;
          const o = e.a === nid ? e.b : e.a;
          if (prev.has(o)) continue;
          prev.set(o, { n: nid, e: eid });
          q.push(o);
        }
      }
      if (goal < 0) continue;
      // node path → polyline
      const chain: { e: RoadEdge; from: number }[] = [];
      for (let n = goal; prev.get(n)!.n >= 0; n = prev.get(n)!.n) {
        const p = prev.get(n)!;
        chain.unshift({ e: edgeById.get(p.e)!, from: p.n });
      }
      const pts: number[] = [];
      for (const c of chain) {
        const P = c.e.points;
        const fwd = c.e.a === c.from;
        const off = c.e.laneOffset ?? 1.8;
        for (let k = 0; k < P.length; k++) {
          const p = P[fwd ? k : P.length - 1 - k];
          const nx = P[fwd ? Math.min(P.length - 1, k + 1) : Math.max(0, P.length - 2 - k)];
          let tx = nx.x - p.x, tz = nx.z - p.z;
          const tl = Math.sqrt(tx * tx + tz * tz);
          if (tl < 1e-3) {
            if (pts.length >= 3) continue;
            tx = 0;
            tz = 1;
          } else {
            tx /= tl;
            tz /= tl;
          }
          // keep right
          pts.push(p.x - R.x - tz * off, p.y, p.z - R.z + tx * off);
        }
      }
      if (pts.length < 6) continue;
      const P = new Float32Array(pts);
      const np = P.length / 3;
      const cum = new Float32Array(np);
      for (let k = 1; k < np; k++) cum[k] = cum[k - 1] + Math.sqrt((P[k * 3] - P[k * 3 - 3]) ** 2 + (P[k * 3 + 2] - P[k * 3 - 1]) ** 2);
      this.buses.push({ pts: P, cum, len: cum[np - 1], s: 0, wait: EX.busWait + rng.next() * 4, slot: b, paint: [0xffb38a, 0x5cc8d6, 0xf3f1ec, 0xffe39a][b % 4], alive: true, boarded: 0, x: P[0], z: P[2] });
    }
  }

  private busPose(b: Bus, out: THREE.Matrix4): void {
    const P = b.pts, cum = b.cum;
    const s = Math.min(b.len, b.s);
    let i = 0;
    while (i < cum.length - 2 && cum[i + 1] < s) i++;
    const seg = Math.max(1e-3, cum[i + 1] - cum[i]);
    const k = (s - cum[i]) / seg;
    const x = P[i * 3] + (P[i * 3 + 3] - P[i * 3]) * k, y = P[i * 3 + 1] + (P[i * 3 + 4] - P[i * 3 + 1]) * k, z = P[i * 3 + 2] + (P[i * 3 + 5] - P[i * 3 + 2]) * k;
    const yaw = Math.atan2(P[i * 3 + 3] - P[i * 3], P[i * 3 + 5] - P[i * 3 + 2]);
    b.x = x;
    b.z = z;
    out.compose(_v.set(x, y, z), _q.setFromAxisAngle(UP, yaw), _s.set(1, 1, 1));
  }

  private updateBuses(dt: number): void {
    const m = this.busMesh, J = this.busJ;
    if (!m || !J) return;
    let c = 0;
    const a = J.array as Float32Array;
    for (const b of this.buses) {
      if (!b.alive) continue;
      if (b.wait > 0) b.wait -= dt;
      else b.s += EX.busSpeed * dt;
      if (b.s >= b.len) {
        b.alive = false;
        continue;
      }
      this.busPose(b, _m);
      if (c >= 16) continue;
      m.setMatrixAt(c, _m);
      a[c * 4] = b.paint;
      a[c * 4 + 1] = b.wait > 0 ? 1 : 0; // hazards while boarding
      a[c * 4 + 2] = 0;
      a[c * 4 + 3] = -1;
      c++;
    }
    m.count = c;
    m.visible = c > 0;
    if (c > 0) {
      m.instanceMatrix.needsUpdate = true;
      J.needsUpdate = true;
    }
  }

  private touchBuses(x: number, z: number, rad: number, vx: number, vz: number, sp: number): void {
    for (const b of this.buses) {
      if (!b.alive) continue;
      const dx = b.x - x, dz = b.z - z;
      if (dx * dx + dz * dz < rad * rad + 30) this.busToBody(b, vx * 0.2, 0, vz * 0.2, sp);
    }
  }

  private busToBody(b: Bus, vx: number, vy: number, vz: number, impact: number): void {
    b.alive = false;
    this.busPose(b, _m);
    const r = this.jam!.addRecord('bus', _m, b.paint);
    if (r >= 0) {
      this.jam!.flags[r] &= ~JF.still;
      this.jam!.promote(r, vx, vy, vz, impact);
    }
  }

  // ─────────────────────────────── rooftops ───────────────────────────────

  private updateRoofs(): void {
    const w = this.walkers!;
    for (const r of this.roofs) {
      if (this.t < r.nextLift) continue;
      r.nextLift = this.t + EX.liftEvery;
      // a batch climbs aboard (only while a heli hovers there)
      if (!r.heli || !r.heli.alive) continue;
      let n = 0;
      for (let k = r.people.length - 1; k >= 0 && n < 7; k--) {
        const i = r.people[k];
        r.people.splice(k, 1);
        if (!w.alive(i)) continue;
        w.kind[i] = WK.lift;
        w.fade(i, 0.6 + n * 0.25);
        n++;
        this.stats.lifted++;
      }
    }
  }

  // ─────────────────────────────── sound ───────────────────────────────

  private sounds(dt: number, cam: THREE.Vector3): void {
    const au = this.ctx.audio.cineExodus;
    const jam = this.jam!;
    if (!au) return;
    const R = this.root.position;
    const hasJam = jam.lines.length > 0 && !jam.unwinding;
    this.hornAt -= dt;
    if (hasJam && this.hornAt <= 0) {
      this.hornAt = (0.5 + Math.random()) / Math.max(0.2, EX.hornsPerS);
      const a = Math.random() * 6.28, d = 20 + Math.random() * 180;
      if (jam.randomNear(cam.x + Math.cos(a) * d, cam.z + Math.sin(a) * d, 70, _v)) au.horn(_v.set(_v.x + R.x, _v.y + R.y, _v.z + R.z));
    }
    this.farHornAt -= dt;
    if (hasJam && this.farHornAt <= 0) {
      const n = jam.countNear(cam.x, cam.z, 800);
      this.farHornAt = n > 20 ? 0.4 + 120 / n : 3;
      if (n > 20) {
        const a = Math.random() * 6.28, d = 250 + Math.random() * 500;
        if (jam.randomNear(cam.x + Math.cos(a) * d, cam.z + Math.sin(a) * d, 120, _v)) au.horn(_v.set(_v.x + R.x, _v.y + R.y, _v.z + R.z), true);
      }
    }
    this.alarmAt -= dt;
    if (this.alarmAt <= 0) {
      this.alarmAt = 0.7;
      for (let s = 0; s < 2; s++) {
        const front = jam.alarmFront(s, _v2);
        if (front < 0 || front > 2500) continue;
        for (let k = 0; k < 3; k++) {
          const a = Math.random() * 6.28;
          if (jam.randomNear(_v2.x + Math.cos(a) * front, _v2.z + Math.sin(a) * front, 25, _v)) {
            au.alarm(_v.set(_v.x + R.x, _v.y + R.y, _v.z + R.z));
            break;
          }
        }
      }
    }
    this.crowdAt -= dt;
    if (this.crowdAt <= 0 && this.walkers) {
      this.crowdAt = 0.5;
      const w = this.walkers;
      const n = w.slots();
      let c = 0, sd = 0;
      for (let i = 0; i < n; i++) {
        if (w.kind[i] !== WK.flee && w.kind[i] !== WK.dive && w.kind[i] !== WK.jam) continue;
        const dx = w.px(i) - cam.x, dz = w.pz(i) - cam.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < 150 * 150) {
          c++;
          sd += Math.sqrt(d2);
        }
      }
      if (c > 0) au.crowd(sd / c, c);
    }
  }

  /** The chip: the director cuts to the crowd (the densest stretch near you, or the threat). */
  filmCrowd(): string {
    const ctx = this.ctx;
    const th = this.threat;
    const R = this.root.position;
    let x: number, z: number;
    if (th) {
      x = th.x;
      z = th.z;
    } else if (this.zone) {
      x = this.zone.cx;
      z = this.zone.cz;
    } else return 'exodus: nothing to film';
    _v.set(x + R.x, 0, z + R.z);
    try {
      _v.y = ctx.world.groundHeightAt(_v.x, _v.z);
    } catch {
      /* streaming */
    }
    const d = ctx.features.director;
    if (d?.cut) return d.cut(_v.clone(), { radius: th ? th.r * 0.6 : 300, seconds: 6 });
    if (d) d.request({ position: _v.clone(), kind: 'exodus', radius: 300, duration: 6, score: 3 });
    return 'exodus: director shot requested';
  }

  // ─────────────────────────────── state ───────────────────────────────
  state(): Record<string, unknown> {
    const w = this.walkers, jam = this.jam;
    return {
      phase: this.phase,
      t: Math.round(this.t),
      zone: this.zone ? { kind: this.zone.kind, name: this.zone.name } : null,
      threat: this.threat ? { kind: this.threat.kind, r: Math.round(this.threat.r), eta: Math.round(this.threat.eta), tracked: this.threat.track || false } : null,
      exits: this.exits.length,
      field: this.field ? { cells: this.field.cells, ready: true } : this.building ? { building: Math.round(this.building.progress * 100) } : null,
      walkers: w ? w.live : 0,
      proxies: this.proxies ? { active: this.proxies.active, cap: this.proxies.K, binds: this.proxies.binds } : null,
      papers: this.papers ? { drawn: this.papers.mesh.count, airborne: this.papers.airborne } : null,
      music: this.musicHeld ? 'last-stand string note' : undefined,
      jam: jam ? { cars: jam.count, lines: jam.lines.length, live: jam.live.length, ...jam.stats } : null,
      buses: this.buses.filter((b) => b.alive).length,
      roofs: this.roofs.length,
      auto: EX.autoEvacuate,
      ...this.stats,
    };
  }

  dispose(): void {
    for (const f of this.off) f();
    this.off.length = 0;
    this.reset(false);
    this.syncTraffic();
    this.proxies?.dispose();
    this.walkers?.dispose();
    this.papers?.dispose();
    this.jam?.dispose();
    this.sirens?.dispose();
    if (this.busMesh) {
      this.busMesh.removeFromParent();
      this.busMesh.geometry.dispose();
    }
    this.root?.removeFromParent();
    this.banner.dispose();
  }
}

/** The emergency alert on YOUR phone: a phone-style banner sliding in from the top (DOM, no backdrop-filter). */
class AlertBanner {
  private el: HTMLDivElement | null = null;
  private hideAt = 0;

  show(title: string, body: string, ms: number, now: number): void {
    if (typeof document === 'undefined') return;
    if (!this.el) {
      const el = document.createElement('div');
      el.className = 'exodus-alert keep';
      el.style.cssText =
        'position:fixed;left:50%;top:10px;transform:translate(-50%,-140%);z-index:60;width:min(420px,92vw);' +
        'background:rgba(250,248,244,0.97);color:#1d1f24;border-radius:18px;padding:10px 14px 11px;' +
        'box-shadow:0 10px 30px rgba(0,0,0,0.35);font:14px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;' +
        'transition:transform 0.45s cubic-bezier(.2,.9,.3,1.2);pointer-events:none;';
      document.body.appendChild(el);
      this.el = el;
    }
    this.el.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;font-size:11px;letter-spacing:.06em;color:#b8302a;font-weight:700">' +
      '<span style="font-size:15px">⚠️</span>EMERGENCY ALERT<span style="margin-left:auto;color:#777;font-weight:500;letter-spacing:0">now</span></div>' +
      `<div style="font-weight:700;margin-top:3px">${title}</div><div style="color:#444;margin-top:1px">${body}</div>`;
    const el = this.el;
    requestAnimationFrame(() => (el.style.transform = 'translate(-50%,0)'));
    this.hideAt = now + ms / 1000;
  }

  update(now: number): void {
    if (this.el && this.hideAt > 0 && now > this.hideAt) {
      this.el.style.transform = 'translate(-50%,-140%)';
      this.hideAt = 0;
    }
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}

/** The part [s0, s1] (m of arc length) of a root-space x y z polyline. */
function cutLine(pts: number[], s0: number, s1: number): number[] {
  const out: number[] = [];
  let acc = 0;
  for (let i = 0; i + 3 < pts.length; i += 3) {
    const ax = pts[i], ay = pts[i + 1], az = pts[i + 2], bx = pts[i + 3], by = pts[i + 4], bz = pts[i + 5];
    const L = Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
    const e0 = acc, e1 = acc + L;
    acc = e1;
    if (e1 < s0 || L < 1e-4) continue;
    if (e0 > s1) break;
    const k0 = Math.max(0, (s0 - e0) / L), k1 = Math.min(1, (s1 - e0) / L);
    if (out.length === 0) out.push(ax + (bx - ax) * k0, ay + (by - ay) * k0, az + (bz - az) * k0);
    out.push(ax + (bx - ax) * k1, ay + (by - ay) * k1, az + (bz - az) * k1);
  }
  return out;
}
