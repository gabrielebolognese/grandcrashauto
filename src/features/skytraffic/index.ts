/**
 * P04 · BUSY SKIES (T7). Hundreds of flights between airports across the endless world: real planes near you,
 * instanced impostors with blinking strobes out to 25 km, data beyond (map, targeting). The system lives in
 * src/missiles (SkyFlights / SkyImpostors / AirTraffic, `ctx.skyTraffic`); this folder is the player / video-maker side:
 * the `traffic` and `board` commands, the density setting (god menu World → Sky traffic), pilotless sky planes in
 * Spawn, the Codex entry and the agent state. See docs/part4/P04.md.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { SKY_LABEL, SKY_SPEED } from '../../missiles/AirTraffic';
import type { MissileSystem } from '../../missiles/MissileSystem';
import { ALL_PLANE_TYPES, type PlaneTypeId } from '../../plane/types';
import { registerMapAction } from '../../ui/map/actions';
import { len3, len2 } from '../../core/math';

const NAME = 'skytraffic';

const DENSITY: { value: number; label: string; words: string[] }[] = [
  { value: 0, label: 'Off', words: ['off', 'none', '0'] },
  { value: 0.5, label: 'Light', words: ['light', 'low', '0.5'] },
  { value: 1, label: 'Normal', words: ['normal', 'default', '1'] },
  { value: 2, label: 'Busy', words: ['busy', '2'] },
  { value: 3, label: 'Holiday rush', words: ['holiday', 'rush', 'max', '3'] },
];
const densityLabel = (d: number) => DENSITY.reduce((b, x) => (Math.abs(x.value - d) < Math.abs(b.value - d) ? x : b)).label;

let ctxRef: GameContext | null = null;
/** Go-arounds seen this session (agent state). */
let goArounds = 0;

/**
 * The surprise: a NEWS TICKER. A plane with people on board going down reads like breaking news ("📰 BREAKING · SW 214
 * to Cloud Atoll · 312 on board is going down"); a nuke through a corridor rolls several into one line.
 */
class SkyTrafficFeature implements FeatureSystem {
  readonly name = NAME;
  private downT = 0;
  private downs: string[] = [];
  private off: (() => void) | null = null;

  constructor(private ctx: GameContext) {}

  private offGa: (() => void) | null = null;

  init(): void {
    this.off = this.ctx.events.on('skytraffic.down', (e) => {
      if (!this.downs.length) this.downT = Math.max(this.downT, 0.6); // gather a shock wave's victims into one line
      if (this.downs.length < 8) this.downs.push(`${e.flightNo}${e.dest ? ` to ${e.dest}` : ''}${e.pax > 1 ? ` · ${e.pax} on board` : ''}`);
    });
    this.offGa = this.ctx.events.on('skytraffic.goAround', () => {
      goArounds++;
    });
  }

  dispose(): void {
    this.off?.();
    this.off = null;
    this.offGa?.();
    this.offGa = null;
  }

  update(dt: number): void {
    this.downT -= dt;
    if (this.downs.length && this.downT <= 0) {
      this.downT = 4;
      const t = this.downs.length === 1 ? `📰 BREAKING · ${this.downs[0]} is going down` : `📰 BREAKING · ${this.downs.length} planes going down: ${this.downs.slice(0, 3).join(' · ')}`;
      this.downs.length = 0;
      this.ctx.events.emit('toast', { text: t, ms: 2600 });
    }
  }
}

registerFeature({
  name: NAME,
  ids: ['P04'],
  slot: 'fx',
  create: (ctx) => {
    ctxRef = ctx;
    return new SkyTrafficFeature(ctx);
  },
});

const msOf = (ctx: GameContext) => (ctx.missiles as MissileSystem | undefined) ?? null;

/** Where "you" are (ABSOLUTE): the flown plane, else the camera. */
function meAbs(ctx: GameContext): { x: number; z: number; y: number } {
  const o = ctx.origin.offset;
  const p = ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.state.position : ctx.engine.camera.position;
  return { x: p.x + o.x, z: p.z + o.z, y: p.y };
}

function nearestId(ctx: GameContext, type?: PlaneTypeId): number | null {
  const ms = msOf(ctx);
  if (!ms) return null;
  const me = meAbs(ctx);
  let best: number | null = null, bd = Infinity;
  for (const p of ms.sky) {
    if (p.hit || (type && p.type !== type)) continue;
    const d = len3(p.ax - me.x, p.az - me.z, (p.alt - me.y) * 0.5);
    if (d < bd) {
      bd = d;
      best = p.id;
    }
  }
  return best;
}

const f0 = (v: number) => Math.round(v).toString();

function listTraffic(ctx: GameContext, n: number, onlyReal: boolean): string {
  const ms = msOf(ctx);
  if (!ms) return 'error: no sky traffic';
  const me = meAbs(ctx);
  const rows = ms.sky
    .filter((p) => !onlyReal || p.real)
    .map((p) => ({ p, d: len2(p.ax - me.x, p.az - me.z) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, n);
  if (!rows.length) return 'no planes in the sky (traffic density 1 brings them back)';
  return rows
    .map(({ p, d }) => `#${p.id}${p.real ? '*' : ''} ${p.name}${p.pax ? ` · ${p.pax} on board` : ''}${p.phase && p.phase !== 'cruise' && !p.hit ? ` · ${p.phase.toUpperCase()}` : ''} · ${p.hit ? 'SHOT DOWN' : `${f0(p.alt)} m · hdg ${f0(p.heading)}° · ${f0(p.speed * 3.6)} km/h`} · ${(d / 1000).toFixed(1)} km`)
    .join('\n');
}

registerAgentCommand(
  'traffic',
  (args, _raw, ctx) => {
    const ms = msOf(ctx);
    const sky = ctx.skyTraffic;
    if (!ms || !sky) return 'error: no sky traffic';
    const k = args[0] ?? '';
    if (k === 'count') {
      const c = sky.count;
      return `${c.flights} flights in the sky · ${c.real} real planes · ${c.impostors} impostors · density ${sky.density} (${densityLabel(sky.density)})`;
    }
    if (k === 'density') {
      const w = (args[1] ?? '').toLowerCase();
      if (!w) return `density ${sky.density} (${densityLabel(sky.density)}) — traffic density 0..3 | off | light | normal | busy | holiday`;
      const named = DENSITY.find((x) => x.words.includes(w));
      const v = named ? named.value : parseFloat(w);
      if (!Number.isFinite(v)) return 'error: traffic density 0..3 | off | light | normal | busy | holiday';
      sky.density = v;
      return `sky traffic density ${sky.density} (${densityLabel(sky.density)}) — the sky fills / thins out over a few seconds`;
    }
    if (k === 'real') return listTraffic(ctx, 50, true);
    if (k === 'airports' || k === 'final' || k === 'approach') {
      const st = ms.flights.streams();
      if (!st.length) return 'no approach queue yet (the 3 nearest airports within 22 km get one within a few seconds; density > 0)';
      const ids = (l: number[]) => l.map((i) => `#${i}`).join(', ');
      return st
        .map(
          (s) =>
            `${s.name} (${s.id}) · runway heading ${s.heading}°${s.blocked ? (s.you ? ' · RUNWAY BLOCKED BY YOU' : ' · RUNWAY BLOCKED') : ''} · on final: ${s.final.map((q) => `#${q.id} ${(q.out / 1000).toFixed(1)} km`).join(', ') || '-'}` +
            `${s.joining.length ? ` · joining: ${ids(s.joining)}` : ''}${s.circuit.length ? ` · go-around circuit: ${ids(s.circuit)}` : ''}${s.diverting.length ? ` · diverting: ${ids(s.diverting)}` : ''}` +
            `${s.takeoff.length ? ` · taking off: ${ids(s.takeoff)}` : ''}${s.parked.length ? ` · parked: ${ids(s.parked)}` : ''}${s.goArounds ? ` · ${s.goArounds} go-around${s.goArounds > 1 ? 's' : ''} so far` : ''}`,
        )
        .join('\n');
    }
    if (k === 'goaround' || k === 'go-around' || k === 'around') {
      const w = (args[1] ?? 'next').replace('#', '');
      let id = parseInt(w, 10);
      if (!Number.isFinite(id)) {
        // the plane nearest the threshold of the nearest queue
        const st = ms.flights.streams();
        const me = meAbs(ctx);
        let best = -1, bd = Infinity;
        for (const s of st) {
          const q = s.final[0];
          if (!q) continue;
          const i = sky.info(q.id);
          const d = i ? len2(i.ax - me.x, i.az - me.z) : Infinity;
          if (d < bd) {
            bd = d;
            best = q.id;
          }
        }
        if (best < 0) return 'error: nobody on final (traffic airports)';
        id = best;
      }
      return ms.flights.forceGoAround(id);
    }
    if (k === 'block') {
      const spot = ms.flights.blockSpot();
      if (!spot) return 'error: no airport runway near you';
      let r = '';
      try {
        r = ctx.commands.exec(`teleport at ${Math.round(spot.ax)} ${Math.round(spot.az)} heading ${Math.round(spot.heading)}`);
      } catch (err) {
        r = `error: ${(err as Error).message}`;
      }
      if (r.startsWith('error')) return r;
      return `${r} · you sit on the runway of ${spot.name}, facing the approach · #${spot.id} is on final: it goes around over your roof in ~30 s (the next ones too while you stay)`;
    }
    if (k === 'all') return listTraffic(ctx, 2000, false);
    if (k === 'route') {
      const id = parseInt((args[1] ?? '').replace('#', ''), 10);
      if (!Number.isFinite(id)) return 'error: traffic route <plane #>';
      const r = sky.route(id);
      return r.length ? r.map(([x, z]) => `${Math.round(x)} ${Math.round(z)}`).join(' → ') : `error: no route for #${id}`;
    }
    if (k === 'size' || k === 'scale') {
      // ASK-T2 (T2-N10): traffic size <# | nearest> [×0.05..24]
      const w = (args[1] ?? 'nearest').replace('#', '');
      const id = w === 'nearest' ? nearestId(ctx) : parseInt(w, 10);
      if (id === null || !Number.isFinite(id)) return 'error: traffic size <plane # | nearest> [0.05..24]';
      if (args[2] === undefined) return `#${id} is ×${(sky.scaleOf?.(id) ?? 1).toFixed(2)}`;
      const want = parseFloat(args[2].replace(/^[x×]/, ''));
      if (!Number.isFinite(want) || !sky.setScale) return 'error: traffic size <plane # | nearest> [0.05..24]';
      const r = sky.setScale(id, want);
      if (typeof r === 'string') return `error: ${r}`;
      const p = sky.byId(id);
      return `#${id} ${p?.name ?? ''} is now ×${r.toFixed(2)}${p ? ` (${Math.round(p.visual.dims.length * r)} m long)` : ''} — pinned 3 min; ram it, shoot it, it breaks at its size`;
    }
    if (k === 'info') {
      const id = parseInt((args[1] ?? '').replace('#', ''), 10);
      const i = Number.isFinite(id) ? sky.info(id) : null;
      return i ? JSON.stringify(i) : 'error: traffic info <plane #>';
    }
    const n = /^\d+$/.test(k) ? Math.max(1, Math.min(2000, parseInt(k, 10))) : 20;
    return listTraffic(ctx, n, false);
  },
  'traffic [n | all | real | count | airports | density 0..3|off|light|normal|busy|holiday | route <#> | info <#> | size <#|nearest> [0.05..24] | goaround [#|next] | block] — the busy sky: the nearest 20 flights (any distance; * = a real plane right now; TAKEOFF / APPROACH / LANDING / PARKED / JOINING / GO-AROUND / DIVERTING near airports), ids work at any distance (an action promotes a far plane in ~1 frame). airports = the approach queues (on final, nearest the runway first), joiners, go-around circuits, departures, RUNWAY BLOCKED. goaround = send a plane on final around now. block = teleport onto the nearest runway facing the approach: arrivals go around over you. size = shrink a sky plane to a toy (×0.05) or blow it up to a 900 m giant (×24): colliders, mass, breakup pieces, fires and contrails follow',
  { feature: NAME, aliases: ['sky'], override: true },
);

registerAgentCommand(
  'board',
  (args, _raw, ctx) => {
    // T8 hook (FR-0004): `board parked <nearest|car|truck|jet>`: the character on foot climbs into something parked
    if (args[0] === 'parked') return ctx.features.boarding?.command(args.slice(1)) ?? 'error: the boarding feature is off';
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    const k = args[0] ?? 'nearest';
    let id: number | null;
    if (k === 'nearest' || k === '') id = nearestId(ctx);
    else if ((ALL_PLANE_TYPES as readonly string[]).includes(k)) id = nearestId(ctx, k as PlaneTypeId);
    else id = parseInt(k.replace('#', ''), 10);
    // T1 hook (HEALTH-676): T2-N06's storyboard shares 'board' (board play / add / auto …): any other word goes there
    if (Number.isNaN(id) && ctx.commands.has('storyboard')) return ctx.commands.exec(`storyboard ${_raw.trim().replace(/^\S+\s*/, '')}`);
    if (id === null || !Number.isFinite(id)) return 'error: board nearest | <plane #> | <type: airliner jumbo bizjet prop viper hammerhead wraith>';
    for (const c of ['ap off', 'release']) {
      try {
        if (ctx.commands.has(c.split(' ')[0])) ctx.commands.exec(c);
      } catch {
        /* no agent */
      }
    }
    return sky.board(id);
  },
  'board parked <nearest|car|truck|jet|plane|<type>> [run] | stop — on foot: climb into something parked, door / ladder and all, then drive / fly it (FR-0004) · board nearest | <plane #> | <type> — take a sky plane\'s controls: it leaves the sky and you fly it from its exact altitude, heading and speed (from the car, on foot, as the hero or from another plane)',
  { feature: NAME },
);

// the map card (U02 'plane' actions): 🛫 Board, after Nuke
registerMapAction({
  id: 'sky.board', label: 'Board', icon: '🛫', targets: ['plane'], feature: NAME, order: 45, tone: 'mint', aliases: ['board'],
  doc: "take that sky plane's controls at its altitude, heading and speed (P04: any distance; from the car, on foot, as the hero)",
  when: (t, ctx) => !!ctx.skyTraffic && Number.isFinite(Number(t.id)),
  run: (t, ctx) => ctx.skyTraffic?.board(Number(t.id)) ?? 'error: no sky traffic',
});

registerAgentState(NAME, (ctx) => {
  const sky = ctx.skyTraffic;
  if (!sky) return null;
  const c = sky.count;
  return { flights: c.flights, real: c.real, impostors: c.impostors, density: sky.density, goArounds: goArounds };
});

registerBookmarkPart(NAME, (ctx) => {
  const d = ctx.skyTraffic?.density ?? 1;
  return d === 1 ? '' : `traffic density ${d}`;
});

registerGodItem({
  id: 'skytraffic.density', tab: 'world', section: 'Sky traffic', label: 'Sky traffic', icon: '✈️', feature: NAME, kind: 'choice',
  options: DENSITY.map((d) => ({ value: String(d.value), label: d.label })),
  get: () => String(ctxRef?.skyTraffic?.density ?? 1),
  set: (v) => {
    if (ctxRef?.skyTraffic) ctxRef.skyTraffic.density = Number(v);
  },
  command: 'traffic density 2',
});

registerGodItem({
  id: 'skytraffic.board', tab: 'world', section: 'Sky traffic', label: 'Board the nearest sky plane', icon: '🛫', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = ctxRef;
    if (!ctx?.skyTraffic) return;
    const id = nearestId(ctx);
    const r = id === null ? 'error: no plane in the sky' : ctx.skyTraffic.board(id);
    if (r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2200 });
  },
  command: 'board nearest',
});

// G03 leave-behind / Spawn: a pilotless plane in the air (straight on, slowly sinking until it hits something)
for (const t of ALL_PLANE_TYPES) {
  registerSpawnable({
    id: `plane.${t}`, name: `${SKY_LABEL[t]} · nobody at the controls`, icon: '🛩', group: 'Sky planes', feature: NAME, cost: { bodies: 1, draws: 3 }, footprint: 40,
    spawn(at, ctx): SpawnHandle | null {
      const sky = ctx.skyTraffic;
      if (!sky) return null;
      let g = 0;
      try {
        const gg = ctx.world.groundHeightAt(at.position.x, at.position.z);
        g = Number.isFinite(gg) ? gg : 0;
      } catch {
        g = 0;
      }
      const pos = at.position.clone();
      // on the ground (front / crosshair / map): 150 m up; in the sky: where it was asked, at least 60 m up
      pos.y = at.how === 'sky' ? Math.max(pos.y, g + 60) : Math.max(pos.y, g) + 150;
      const v = at.velocity && at.velocity.length() > 25 ? at.velocity.clone() : new THREE.Vector3(Math.sin(at.yaw) * SKY_SPEED[t] * 0.9, 0, Math.cos(at.yaw) * SKY_SPEED[t] * 0.9);
      const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.atan2(v.x, v.z), 0, 'YXZ'));
      const id = sky.adopt({ type: t, pos, quat, vel: v, pilotless: true });
      const out = new THREE.Vector3();
      return {
        get alive() {
          const p = sky.byId(id);
          return !!p && !p.down;
        },
        get position() {
          const p = sky.byId(id);
          return p ? out.copy(p.pos) : null;
        },
        despawn() {
          sky.remove(id);
        },
      };
    },
  });
}

registerCodex({
  id: 'P04',
  title: 'Busy skies',
  pitch: 'Hundreds of planes on real routes: tap any of them to hunt it, ram it or take its controls.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'N map → click any plane (2 km or 40 km away): ✈ Shoot down · 💥 Ram it · 👁 Watch it · ☢️ Nuke · 🎯 Shoot (turret) · 🛫 Board · Tab → World → Sky traffic: Off / Light / Normal / Busy / Holiday rush · park on a runway: the arrivals go around, thundering over your roof',
    pad: 'MAP → move to a plane, select it → the same card · GOD → World → Sky traffic · park on a runway: arrivals go around over you',
    phone: 'MAP (top right) → tap a plane → the card: Shoot down / Ram it / Watch it / Nuke / Board · ☰ GOD → World → Sky traffic · park on a runway: arrivals go around over you',
  },
  tryIt: 'traffic block; wait 3; traffic airports',
});
