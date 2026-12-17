import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { RoadEdge } from '../../world/types';
import { len2 } from '../../core/math';
import { MCFG } from './config';
import type { Feas, Site, SiteKind } from './types';

/** Kind preference added to the glide ratio when ranking (freeways first: long, flat, hard). */
const KIND_PENALTY: Record<SiteKind, number> = { freeway: 0, lake: 0.06, sea: 0.1, stadium: 0.12, beach: 0.1, park: 0.16, boulevard: 0.2, airport: 0 };
export const KIND_ICON: Record<SiteKind, string> = { freeway: '🛣', boulevard: '🛣', lake: '🌊', sea: '🌊', stadium: '🏟', park: '🌳', beach: '🏖', airport: '🛬' };

/** Words → the site kinds they ask for. */
export const SITE_WORDS: Record<string, SiteKind[]> = {
  freeway: ['freeway', 'boulevard'], highway: ['freeway', 'boulevard'], road: ['freeway', 'boulevard'], route: ['freeway'],
  boulevard: ['boulevard', 'freeway'], street: ['boulevard', 'freeway'],
  lake: ['lake', 'sea'], river: ['lake', 'sea'], water: ['lake', 'sea'], sea: ['sea', 'lake'], ocean: ['sea', 'lake'], bay: ['sea', 'lake'], ditch: ['lake', 'sea'],
  stadium: ['stadium'], arena: ['stadium'], park: ['park'], beach: ['beach'], airport: ['airport'], runway: ['airport'],
};

const blank = (): Site => ({ kind: 'freeway', name: '', ax: 0, az: 0, y: 0, ux: 0, uz: 1, len: 0, width: 0, need: 0, ratio: 0, feas: 'red', dist: 0, bearing: 0, cars: 0 });

export function copySite(src: Site, out: Site = blank()): Site {
  Object.assign(out, src);
  return out;
}

const FIX_WORDS: [SiteKind, string[]][] = [
  ['stadium', ['stadium']],
  ['park', ['park']],
  ['beach', ['beach']],
];

/**
 * T7-N05 · landing sites around a plane (ABSOLUTE): straight highway runs ≥ 1 200 m (ctx.highways.graph), city
 * boulevards, open water with ≥ 2 km of run (lakes, rivers, the sea), the stadium / park / beach targets of the place
 * vocabulary (commands.findTarget, cached 12 s), the nearest airport runway. Each gets a glide feasibility (distance
 * via a final-approach fix vs height × L/D with the wind) → green / amber / red, ranked, ≤ maxSites (+ the airport you
 * will never reach). Refreshed every 2 s by the caller: allocations here are per refresh, never per frame.
 */
export class SiteFinder {
  readonly list: Site[] = [];
  private cand: Site[] = [];
  private fixCache: { kind: SiteKind; ax: number; az: number; name: string }[] = [];
  private fixT = -1e9;
  private fixAt = { x: 1e12, z: 1e12 };

  constructor(private ctx: GameContext) {}

  /**
   * Plane at ABSOLUTE (ax, az), altitude y (absolute), heading (rad, forward = sin, cos); want = preferred kinds
   * (a requested site floats to the top while it is feasible or the only one).
   */
  refresh(ax: number, az: number, y: number, want: readonly SiteKind[] | null, now: number): Site[] {
    const c = this.cand;
    c.length = 0;
    const R = MCFG.siteRange;
    try {
      this.roads(ax, az, R);
    } catch {
      /* highways not ready */
    }
    try {
      this.water(ax, az, R);
    } catch {
      /* terrain not ready */
    }
    try {
      this.fixes(ax, az, now);
    } catch {
      /* no place vocabulary */
    }
    try {
      this.airport(ax, az);
    } catch {
      /* airports off */
    }
    const off = this.ctx.origin.offset;
    const wind = this.ctx.env.wind;
    const wx = wind?.x ?? 0, wz = wind?.z ?? 0;
    const ld = MCFG.ld;
    for (const s of c) {
      const dx = s.ax - ax, dz = s.az - az;
      s.dist = len2(dx, dz);
      s.bearing = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
      // via the final approach fix (finalM before the touchdown point), unless already close
      const F = Math.min(MCFG.finalM, s.dist);
      const fx = s.ax - s.ux * F, fz = s.az - s.uz * F;
      const toFix = len2(fx - ax, fz - az);
      s.need = toFix + F;
      const h = Math.max(1, y - s.y);
      const dl = Math.max(1, s.dist);
      const tail = (wx * dx + wz * dz) / dl; // m/s of tailwind toward it
      const avail = h * ld * Math.max(0.5, 1 + tail / 75);
      s.ratio = s.need / avail;
      s.feas = (s.ratio < 0.75 ? 'green' : s.ratio < 1 ? 'amber' : 'red') as Feas;
      try {
        const tr = this.ctx.features.traffic;
        if (tr && (s.kind === 'freeway' || s.kind === 'boulevard')) s.cars = tr.queryNear(_q.set(s.ax - off.x, s.y, s.az - off.z), 400, _carsOut);
      } catch {
        s.cars = 0;
      }
    }
    const cls = (s: Site) => (s.feas === 'green' ? 0 : s.feas === 'amber' ? 1 : 2);
    const wanted = (s: Site) => (want && want.includes(s.kind) ? -0.5 : 0);
    c.sort((a, b) => cls(a) + wanted(a) - (cls(b) + wanted(b)) || a.ratio + KIND_PENALTY[a.kind] - (b.ratio + KIND_PENALTY[b.kind]));
    // one per kind+name, ≤ maxSites, the airport always offered (even the one you will never reach)
    const out = this.list;
    out.length = 0;
    const seen = new Set<string>();
    let airport: Site | null = null;
    for (const s of c) {
      if (s.kind === 'airport' && !airport) airport = s;
      const key = s.kind + s.name;
      if (seen.has(key)) continue;
      seen.add(key);
      if (out.length < MCFG.maxSites) out.push(s);
    }
    if (airport && !out.includes(airport)) {
      if (out.length >= MCFG.maxSites) out.pop();
      out.push(airport);
    }
    return out;
  }

  // ── straight road runs ──
  private roads(ax: number, az: number, R: number): void {
    const off = this.ctx.origin.offset;
    const hw = this.ctx.highways?.graph;
    let budget = 500;
    if (hw) {
      for (const e of hw.edges) {
        if (budget-- <= 0) break;
        if (e.kind !== 'highway' && e.net !== 'highway') continue;
        this.run(e, ax, az, R, off.x, off.z, 'freeway', MCFG.minHighway);
      }
    }
    const city = this.ctx.world.data?.roads;
    if (city) {
      for (const e of city.edges) {
        if (e.kind !== 'boulevard' && e.kind !== 'highway') continue;
        this.run(e, ax, az, R, off.x, off.z, e.kind === 'highway' ? 'freeway' : 'boulevard', e.kind === 'highway' ? MCFG.minHighway : MCFG.minBoulevard);
      }
    }
  }

  private run(e: RoadEdge, ax: number, az: number, R: number, ox: number, oz: number, kind: SiteKind, minLen: number): void {
    const P = e.points;
    if (P.length < 2) return;
    const p0 = P[0];
    if (len2(p0.x + ox - ax, p0.z + oz - az) > R + 6000) return;
    let s = 0;
    let best = -1, bs = 0, be = 0;
    for (let j = 1; j <= P.length; j++) {
      let ok = j < P.length;
      if (ok) {
        const a = P[s], b = P[Math.min(s + 1, P.length - 1)], q = P[j];
        let dx = b.x - a.x, dz = b.z - a.z;
        const l = len2(dx, dz);
        if (l < 1e-3) ok = false;
        else {
          dx /= l;
          dz /= l;
          const rx = q.x - a.x, rz = q.z - a.z;
          const lat = Math.abs(rx * dz - rz * dx);
          const along = rx * dx + rz * dz;
          ok = lat < 9 && along > 0 && Math.abs(q.y - a.y) < 60;
        }
      }
      if (!ok) {
        const end = j - 1;
        const L = len2(P[end].x - P[s].x, P[end].z - P[s].z);
        if (L >= minLen && L > best) {
          best = L;
          bs = s;
          be = end;
        }
        s = Math.max(s + 1, j - 1);
        if (s >= P.length - 1) break;
      }
    }
    if (best < 0) return;
    const A = P[bs], B = P[be];
    // land from the end nearer to the plane
    const da = len2(A.x + ox - ax, A.z + oz - az), db = len2(B.x + ox - ax, B.z + oz - az);
    const T = da <= db ? A : B, E = da <= db ? B : A;
    const L = best;
    const ux = (E.x - T.x) / L, uz = (E.z - T.z) / L;
    const td = Math.min(250, L * 0.15);
    const st = blank();
    st.kind = kind;
    st.name = kind === 'freeway' ? `Route ${(e.id % 47) + 1}` : `${kind === 'boulevard' ? 'Boulevard' : 'Road'} ${(e.id % 31) + 1}`;
    st.ax = T.x + ox + ux * td;
    st.az = T.z + oz + uz * td;
    st.y = T.y + (E.y - T.y) * (td / L);
    st.ux = ux;
    st.uz = uz;
    st.len = L - td;
    st.width = e.width;
    if (len2(st.ax - ax, st.az - az) <= R) this.cand.push(st);
  }

  // ── open water along 12 bearings ──
  private water(ax: number, az: number, R: number): void {
    const off = this.ctx.origin.offset;
    const ter = this.ctx.terrain;
    if (!ter?.waterAt) return;
    let found = 0;
    const lx = ax - off.x, lz = az - off.z;
    for (let b = 0; b < 12 && found < 3; b++) {
      const a = (b / 12) * Math.PI * 2;
      const ux = Math.sin(a), uz = Math.cos(a);
      for (let d = 1200; d <= R; d += 1500) {
        const x = lx + ux * d, z = lz + uz * d;
        const w = ter.waterAt(x, z);
        if (w === null) continue;
        // an open run of minWater ahead along the same bearing
        let ok = true;
        for (let k = 250; k <= MCFG.minWater; k += 250) {
          if (ter.waterAt(x + ux * k, z + uz * k) === null) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        let sea = false;
        try {
          sea = (this.ctx.world.oceanDistance?.(x, z) ?? 0) > 0;
        } catch {
          sea = false;
        }
        const st = blank();
        st.kind = sea ? 'sea' : 'lake';
        st.name = sea ? 'the open sea' : `Lake ${String.fromCharCode(65 + ((Math.floor((x + off.x) / 1000) * 7 + Math.floor((z + off.z) / 1000) * 13) & 15))}`;
        st.ax = x + off.x + ux * 150;
        st.az = z + off.z + uz * 150;
        st.y = w;
        st.ux = ux;
        st.uz = uz;
        st.len = MCFG.minWater;
        st.width = 300;
        this.cand.push(st);
        found++;
        break;
      }
    }
  }

  // ── stadium / park / beach from the place vocabulary (cached) ──
  private fixes(ax: number, az: number, now: number): void {
    if (now - this.fixT > 12 || len2(ax - this.fixAt.x, az - this.fixAt.z) > 3000) {
      this.fixT = now;
      this.fixAt.x = ax;
      this.fixAt.z = az;
      this.fixCache.length = 0;
      for (const [kind, words] of FIX_WORDS) {
        let t: { x: number; z: number; name: string } | null = null;
        try {
          t = this.ctx.commands.findTarget(words);
        } catch {
          t = null;
        }
        if (t && Number.isFinite(t.x) && Number.isFinite(t.z)) this.fixCache.push({ kind, ax: t.x, az: t.z, name: t.name || kind });
      }
    }
    const off = this.ctx.origin.offset;
    for (const f of this.fixCache) {
      const dx = f.ax - ax, dz = f.az - az;
      const d = len2(dx, dz);
      if (d > MCFG.siteRange || d < 1) continue;
      // straight in from where you are; the stadium: touch down before the stand, slide across the pitch
      const ux = dx / d, uz = dz / d;
      const back = f.kind === 'stadium' ? 160 : 120;
      const st = blank();
      st.kind = f.kind;
      st.name = f.name;
      st.ax = f.ax - ux * back;
      st.az = f.az - uz * back;
      let gy = 0;
      try {
        gy = this.ctx.world.groundHeightAt(st.ax - off.x, st.az - off.z);
      } catch {
        gy = 0;
      }
      st.y = Number.isFinite(gy) ? gy : 0;
      st.ux = ux;
      st.uz = uz;
      st.len = f.kind === 'beach' ? 900 : 320;
      st.width = 120;
      this.cand.push(st);
    }
  }

  // ── the nearest airport ──
  private airport(ax: number, az: number): void {
    const ap = this.ctx.airports;
    if (!ap) return;
    const site = ap.nearest(ax, az);
    const rw = site?.runways[0];
    if (!site || !rw) return;
    const h = (rw.headingDeg * Math.PI) / 180;
    let ux = Math.sin(h), uz = -Math.cos(h);
    // the threshold nearer to the plane
    const t1x = rw.ax - ux * rw.length * 0.5, t1z = rw.az - uz * rw.length * 0.5;
    const t2x = rw.ax + ux * rw.length * 0.5, t2z = rw.az + uz * rw.length * 0.5;
    let tx = t1x, tz = t1z;
    if (len2(t2x - ax, t2z - az) < len2(t1x - ax, t1z - az)) {
      tx = t2x;
      tz = t2z;
      ux = -ux;
      uz = -uz;
    }
    const st = blank();
    st.kind = 'airport';
    st.name = site.name;
    st.ax = tx + ux * 300;
    st.az = tz + uz * 300;
    st.y = site.elevation;
    st.ux = ux;
    st.uz = uz;
    st.len = rw.length - 300;
    st.width = rw.width;
    this.cand.push(st);
  }
}

const _q = new THREE.Vector3();
const _carsOut: THREE.Vector3[] = [];
