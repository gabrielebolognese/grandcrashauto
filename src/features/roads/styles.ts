import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import type { Highways } from '../../highway/Highways';
import { edgesNearRect, getNode, type EdgeRef } from '../../highway/net/lattice';
import { K_BRIDGE, K_ROAD, laneStart, laneWOf, lanesAt, peekRoute, routeGen, storeRoute, type EdgeRoute } from '../../highway/net/route';
import { roadStyleAt } from '../../highway/net/terrainSample';
import { ROAD_STYLE_PRESETS, roadStyle, styleWord } from '../../highway/style/styles';
import { BIOMES } from '../../terrain/biomes/registry';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_ICONS, NEON_DISTRICT_NAMES } from '../../terrain/neon/kit';
import { len2 } from '../../core/math';

/**
 * R02 · Biome road styles, the player-facing side (feature `roads`): `roadstyle` and `drive style <id> [speed N]`.
 * The styles themselves are data in src/highway/style (styles.ts) drawn by the chunk builder; the neon roads have their
 * own material (neonMaterial.ts). Slice 1 (ASK from T4): the neon light-trail roads of the B23 / B26 / B27 realm.
 */

type PlaceOn = (ctx: GameContext, hw: Highways, r: EdgeRoute, s: number, side: 1 | -1, speed: number) => void;

const DQ = newNeonDistrict();
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 20000 ? 1 : 0)} km`);
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
/** Compass word of the direction (dx, dz) (north = −Z). */
const bearing = (dx: number, dz: number) => COMPASS[Math.round((((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360) / 45) % 8];

function me(ctx: GameContext): { ax: number; az: number; yaw: number } {
  const p = playerPose(ctx);
  return { ax: p.position.x + ctx.origin.offset.x, az: p.position.z + ctx.origin.offset.z, yaw: p.yaw };
}

/** Travel side along a route for a wanted yaw: +1 = along +s, −1 = against. */
function sideFor(r: EdgeRoute, s: number, yaw: number): 1 | -1 {
  const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
  return r.tx[i] * Math.sin(yaw) + r.tz[i] * Math.cos(yaw) >= 0 ? 1 : -1;
}

/** Biome keys whose roads take this style (their def's `road.id`, else their key, resolved through the presets). */
function biomeKeysOf(style: string): string[] {
  const out: string[] = [];
  for (const def of BIOMES) {
    const id = (def.road as { id?: unknown } | undefined)?.id;
    if (roadStyle(typeof id === 'string' && id ? id : def.key).id === style) out.push(def.key);
  }
  return out;
}

/** The nearest biome site whose roads have this style (ABSOLUTE), via terrain's findBiome. */
function nearestStyleSite(ctx: GameContext, style: string, ax: number, az: number): { x: number; z: number; d: number; key: string } | null {
  let best: { x: number; z: number; d: number; key: string } | null = null;
  for (const key of biomeKeysOf(style)) {
    let s: { ax: number; az: number } | null = null;
    try {
      s = ctx.terrain?.findBiome?.(key, ax, az) ?? null;
    } catch {
      s = null;
    }
    if (!s) continue;
    const d = len2(s.ax - ax, s.az - az);
    if (!best || d < best.d) best = { x: s.ax, z: s.az, d, key };
  }
  return best;
}

/** The longest bridge span of a route ≥ 40 m (R02: `drive style crystal bridge`), or null. */
function bridgeSpan(r: EdgeRoute): { s0: number; s1: number } | null {
  let best: { s0: number; s1: number } | null = null;
  for (const sp of r.spans) if (sp.kind === K_BRIDGE && sp.s1 - sp.s0 >= 40 && (!best || sp.s1 - sp.s0 > best.s1 - best.s0)) best = sp;
  return best;
}

/** The nearest routed road of a style (any class but spurs) within maxD: route, station, distance (bridge: a route
 * with a bridge, the station 140 m before its longest span). */
function nearestRouted(hw: Highways, style: string, ax: number, az: number, maxD: number, bridge = false): { r: EdgeRoute; s: number; d: number } | null {
  let best: { r: EdgeRoute; s: number; d: number } | null = null;
  for (const r of hw.trafficRoutes()) {
    if (r.L < 300 || roadStyle(r.style).id !== style) continue;
    const sp = bridge ? bridgeSpan(r) : null;
    if (bridge && !sp) continue;
    for (let i = 0; i <= r.n; i += 4) {
      const d = len2(r.x[i] - ax, r.z[i] - az);
      if (d < maxD && (!best || d < best.d)) best = { r, s: sp ? Math.max(0, sp.s0 - 140) : i * r.ds, d };
    }
  }
  return best;
}

function intoCar(ctx: GameContext): void {
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
}

/** A station on r clear of junction zones / trims / exit tapers, nearest to s, on a plain road sample if possible. */
function clearStation(r: EdgeRoute, s: number): number {
  const lo = Math.min(r.L / 2, Math.max(r.forkA, r.trimA, r.exitA ? 300 : 0) + 60);
  const hi = Math.max(r.L / 2, r.L - Math.max(r.forkB, r.trimB, r.exitB ? 300 : 0) - 60);
  let st = Math.max(lo, Math.min(hi, s));
  for (let k = 0; k < 40; k++) {
    const i = Math.max(0, Math.min(r.n, Math.round(st / r.ds)));
    if (r.kind[i] === K_ROAD) break;
    st = Math.max(lo, Math.min(hi, st + (k % 2 ? -1 : 1) * (k + 1) * 30));
  }
  return st;
}

let farBusy = false;

/**
 * `drive style <id> [speed N]`: the car on the nearest road of that style. Routed within 8 km → straight onto it
 * behind a fade. Else the nearest biome with that style (the neon realm is 700 km+ due south): a time-sliced job
 * picks the nearest highway of that style around its site, routes it (route.ts generator, ≤ 2 ms slices, cached for
 * the streamer), then G02's teleporter takes you there (origin re-centred, streaming behind the warp) and the car
 * arrives rolling in its lane at the asked speed.
 */
export function driveStyle(ctx: GameContext, hw: Highways, rest: string[], speed: number, placeOn: PlaceOn): string {
  const word = rest.find((w) => styleWord(w) !== '');
  const want = word ? styleWord(word) : '';
  if (!want) return `error: drive style <${Object.keys(ROAD_STYLE_PRESETS).join('|')}> [speed N [kmh]] · e.g. drive style neon speed 70`;
  const st = roadStyle(want);
  const wantBridge = rest.includes('bridge');
  const { ax, az, yaw } = me(ctx);
  const near = nearestRouted(hw, want, ax, az, 8000, wantBridge);
  if (near) {
    const r = near.r;
    const s = wantBridge ? near.s : clearStation(r, near.s);
    // onto a bridge: drive TOWARD the span
    const sp = wantBridge ? bridgeSpan(r) : null;
    const side = sp ? (sp.s0 >= s ? 1 : -1) : sideFor(r, s, yaw);
    intoCar(ctx);
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      try {
        placeOn(ctx, hw, r, s, side, speed);
      } catch (err) {
        console.error('[roads] drive style failed', err);
      }
    };
    ctx.ui.fade(go);
    window.setTimeout(go, 1500);
    return `${st.icon} driving a ${st.name} · ${r.desc.a.name || r.desc.a.key} → ${r.desc.b.name || r.desc.b.key} · ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h)${districtWord(r, s)}`;
  }
  const tp = ctx.features.teleport;
  if (!tp) return 'error: no road of that style near you and the teleport feature is off (?no=teleport)';
  const site = nearestStyleSite(ctx, want, ax, az);
  if (!site) return `error: no biome with ${st.name}s found from here`;
  if (farBusy) return `${st.icon} already finding a ${st.name}…`;
  farBusy = true;
  const R = 6500;
  let phase = 0;
  let edges: EdgeRef[] = [];
  let k = 0;
  let pick: EdgeRef | null = null;
  let gen: Generator<void, EdgeRoute | null> | null = null;
  let route: EdgeRoute | null = null;
  // candidates by distance (bridge: route them in turn until one has a bridge)
  const cands: { e: EdgeRef; d: number }[] = [];
  let ci = 0;
  const fail = (why: string) => {
    farBusy = false;
    ctx.events.emit('toast', { text: `${st.icon} ${why}`, ms: 3000 });
    return true;
  };
  ctx.tasks.enqueue('roads', () => {
    try {
      const t0 = performance.now();
      if (phase === 0) {
        edges = edgesNearRect(site.x - R, site.z - R, site.x + R, site.z + R, 0).filter((e) => !e.mega && !e.sky);
        phase = 1;
        return false;
      }
      if (phase === 1) {
        while (k < edges.length && performance.now() - t0 < 2) {
          const e = edges[k++];
          const A = getNode(e.a), B = getNode(e.b);
          if (!A || !B) continue;
          const mx = (A.x + B.x) / 2, mz = (A.z + B.z) / 2;
          if (roadStyle(roadStyleAt(mx, mz)).id !== want) continue;
          cands.push({ e, d: len2(mx - site.x, mz - site.z) });
        }
        if (k < edges.length) return false;
        if (!cands.length) return fail(`no highway of that style found around the ${site.key} biome yet`);
        cands.sort((a, b) => a.d - b.d);
        phase = 4;
        return false;
      }
      if (phase === 4) {
        // next candidate (bridges: up to 10 tries)
        if (ci >= cands.length || ci >= (wantBridge ? 10 : 1)) {
          if (!route) return fail('that highway could not be routed');
          phase = 3;
          return false;
        }
        pick = cands[ci++].e;
        const cached = peekRoute(pick.key);
        if (cached) {
          if (!route) route = cached;
          if (!wantBridge || bridgeSpan(cached)) {
            route = cached;
            phase = 3;
          }
        } else {
          gen = routeGen(pick.key);
          phase = 2;
        }
        return false;
      }
      if (phase === 2 && gen) {
        while (performance.now() - t0 < 2) {
          const r = gen.next();
          if (r.done) {
            const got = r.value;
            if (got) storeRoute(pick!.key, got);
            if (got && !route) route = got;
            if (got && (!wantBridge || bridgeSpan(got))) {
              route = got;
              phase = 3;
            } else phase = 4;
            break;
          }
        }
        return false;
      }
      if (phase === 3) {
        if (!route) return fail('that highway could not be routed');
        const r = route;
        const span = wantBridge ? bridgeSpan(r) : null;
        const s = span ? Math.max(30, span.s0 - 140) : clearStation(r, r.L / 2);
        const lanes = lanesAt(r, s);
        const laneIdx = Math.max(0.5, Math.min(lanes - 0.5, Math.round(lanes / 2) - 0.5));
        const l = laneStart(r.cls) + laneIdx * laneWOf(r.cls);
        const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
        const px = r.x[i] - r.tz[i] * l, pz = r.z[i] + r.tx[i] * l;
        const yawGo = Math.atan2(r.tx[i], r.tz[i]); // +s: toward the span when it is ahead
        farBusy = false;
        intoCar(ctx);
        tp.go({ name: `${st.name} · ${r.desc.a.name || r.desc.a.key} → ${r.desc.b.name || r.desc.b.key}`, icon: st.icon, ax: px, az: pz }, { alt: 'ground', speed, yaw: yawGo });
        return true;
      }
      return fail('lost the road search');
    } catch (err) {
      console.error('[roads] drive style search failed', err);
      return fail('the road search failed');
    }
  }, 1);
  return `${st.icon} finding a ${st.name}: the nearest ${site.key} biome is ${km(site.d)} ${bearing(site.x - ax, site.z - az)} · routing its highway, then the teleport (a few seconds) · ${Math.round(speed)} m/s on arrival`;
}

function districtWord(r: EdgeRoute, s: number): string {
  if (roadStyle(r.style).edges !== 'district') return '';
  const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
  const d = neonDistrictAt(r.x[i], r.z[i], DQ);
  return ` · ${NEON_DISTRICT_ICONS[d.index]} ${NEON_DISTRICT_NAMES[d.index]} district`;
}

/** `roadstyle`: the style under the car + the styles routed around you + the nearest biome of every other style. */
export function cmdRoadStyle(ctx: GameContext, hw: Highways): string {
  const { ax, az } = me(ctx);
  const lines: string[] = [];
  const h = hw.nearestRoad(ax, az, 40);
  if (h) {
    const st = roadStyle(h.r.style);
    const extra = st.markings === 'neon' ? `${districtWord(h.r, h.s)} · light pulses ${st.pulseSpeed} m/s with the traffic · tyres: ${st.surface}` : ` · tyres: ${st.surface}`;
    lines.push(`under you: ${st.icon} ${st.name} (${st.id}${h.r.style && h.r.style !== st.id ? `, biome ${h.r.style}` : ''}) on ${h.r.net} ${h.r.desc.a.name || h.r.desc.a.key} → ${h.r.desc.b.name || h.r.desc.b.key}${extra}`);
  } else lines.push('under you: no road (off-road)');
  // the styles routed around you (nearest of each)
  const seen = new Map<string, { d: number; x: number; z: number }>();
  for (const r of hw.trafficRoutes()) {
    const id = roadStyle(r.style).id;
    const cur = seen.get(id);
    for (let i = 0; i <= r.n; i += 6) {
      const d = len2(r.x[i] - ax, r.z[i] - az);
      if (!cur || d < cur.d) seen.set(id, { d, x: r.x[i], z: r.z[i] });
    }
  }
  const near = [...seen.entries()].sort((a, b) => a[1].d - b[1].d).map(([id, v]) => `${roadStyle(id).icon} ${id} ${km(v.d)} ${bearing(v.x - ax, v.z - az)}`);
  lines.push(`routed around you: ${near.length ? near.join(' · ') : 'none yet'}`);
  // every other style: its nearest biome
  const far: string[] = [];
  for (const id of Object.keys(ROAD_STYLE_PRESETS)) {
    if (id === 'asphalt' || seen.has(id)) continue;
    const site = nearestStyleSite(ctx, id, ax, az);
    far.push(site ? `${roadStyle(id).icon} ${id}: the ${site.key} biome ${km(site.d)} ${bearing(site.x - ax, site.z - az)} (drive style ${id})` : `${id}: no biome found`);
  }
  if (far.length) lines.push(`further: ${far.join(' · ')}`);
  return lines.join('\n');
}
