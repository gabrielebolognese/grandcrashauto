/**
 * B01 · Lake City (ring 0): the start city's waterfront on the Halcyon Sea. A marina east of the Fishing Pier (24
 * boats, floating docks, the fuel-dock chain), a harbour with three 60 m gantry cranes that fall like dominoes and 120
 * containers that spill and float, and the ferry terminal at the end of the promenade whose car ferries cross the sea
 * every few minutes (ram one, bomb one, ride one, or launch off the lifting linkspan onto its deck).
 * Places: lakecity.marina / .harbour / .ferry / .farshore · commands: lakecity, marina, cranes, ferry · Codex B01.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { CFG } from './config';
import { Beaches } from './beaches';
import { Harbour } from './cranes';
import { Ferries } from './ferry';
import { DECK, lakeLayout } from './gen';
import { southShoreZ } from '../../terrain/gen/geo';
import { Marina } from './marina';
import { Shared } from './shared';
import { buildWaterfront, waterfrontRoot } from './waterfront';
import { len2 } from '../../core/math';

const NAME = 'lakecity';
const BULB_CAP = 200;
const MAX_BATCH = 320;

class LakeCity implements FeatureSystem {
  readonly name = NAME;
  S: Shared | null = null;
  marina: Marina | null = null;
  harbour: Harbour | null = null;
  ferries: Ferries | null = null;
  beaches: Beaches | null = null;
  /** `beaches off`: the crowd areas stay out. */
  beachesOff = false;
  private built = false;
  private visT = 0;
  private near = true;
  private suspended = false;
  private offs: (() => void)[] = [];
  private nearTerminal = false;

  constructor(private ctx: GameContext) {
    ctx.ui.addButton({
      id: `${NAME}.board`,
      slot: 'context',
      label: 'Board the ferry',
      icon: '⛴️',
      modes: ['car', 'foot'],
      priority: 2,
      visible: () => this.nearTerminal,
      onPress: () => {
        const r = this.ferries?.board();
        if (r && !r.startsWith('error')) ctx.events.emit('toast', { text: `⛴️ ${r}`, ms: 2200 });
      },
    });
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('qualityChanged', () => {
        this.S?.applyQuality();
        this.marina?.applyQuality();
      }),
    );
    const off = this.ctx.damage?.onRestore?.((o) => !o?.near && this.restoreAll()); // T1 hook (HEALTH-245): skip partial restores (one chain site)
    if (off) this.offs.push(off);
  }

  private build(): void {
    const ctx = this.ctx;
    const L = lakeLayout(CONFIG.game.seed);
    const S = new Shared(ctx, L, waterfrontRoot(L), BULB_CAP);
    this.S = S;
    S.buildBulbs();
    // static waterfront: one merged mesh + colliders + bulbs
    const st = buildWaterfront(L);
    const mesh = new THREE.Mesh(st.gb.build(), S.mat);
    mesh.name = 'lakecity.static';
    S.addObject(mesh);
    for (const b of st.boxes) S.staticBox(b);
    for (const b of st.bulbs) S.bulb(b.x, b.y, b.z, b.size, b.kind);
    // breakable / moving pieces: one BatchedMesh
    this.marina = new Marina(S);
    this.harbour = new Harbour(S);
    this.ferries = new Ferries(S);
    this.marina.contribute();
    this.harbour.contribute();
    this.ferries.contribute();
    S.buildBatch(MAX_BATCH);
    this.marina.place();
    this.harbour.place();
    this.ferries.place();
    S.applyQuality();
    // beach crowds (C04 areas) on the Halcyon shore: the shoreline scan runs sliced in the background
    this.beaches = new Beaches(ctx);
    this.beaches.start();
  }

  restoreAll(): void {
    this.marina?.restoreAll();
    this.harbour?.restoreAll();
    this.ferries?.restoreAll();
  }

  fixedUpdate(dt: number): void {
    if (!this.built) return;
    this.harbour?.fixedUpdate(dt);
    this.ferries?.fixedUpdate(dt);
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    if (!this.built) {
      if (!ctx.world.data || ctx.game.state === 'boot') return;
      this.built = true;
      this.build();
    }
    const S = this.S;
    if (!S) return;
    this.visT -= dt;
    if (this.visT <= 0) {
      this.visT = 0.5;
      const susp = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
      const cam = ctx.engine.camera.position;
      const d = len2(S.rx - cam.x, S.rz - cam.z);
      const hide = susp || d > CFG.viewDistance;
      if (hide !== S.hidden || susp !== this.suspended) S.setHidden(hide, susp !== this.suspended, susp);
      this.suspended = susp;
      this.near = d < CFG.nearDistance + 400;
      // the context button: near the terminal pier (car or on foot)
      const f = ctx.control?.active?.focus ?? cam;
      const T = S.L.terminal;
      this.nearTerminal = !susp && len2(S.rx + T.ax - S.ax - f.x, S.rz + (T.zPlaza + T.zHinge) / 2 - S.az - f.z) < 110;
      const o = ctx.origin.offset;
      this.beaches?.update(f.x + o.x, f.z + o.z, susp || this.beachesOff);
    }
    const time = ctx.engine.time;
    if (!S.hidden) {
      this.marina?.update(dt, time, this.near);
      this.harbour?.update(dt, alpha);
    }
    this.ferries?.update(dt, alpha);
    S.updateBulbs();
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.marina?.dispose();
    this.harbour?.dispose();
    this.ferries?.dispose();
    this.beaches?.dispose();
    this.beaches = null;
    this.S?.dispose();
    this.S = null;
    this.built = false;
  }
}

let sys: LakeCity | null = null;
registerFeature({ name: NAME, ids: ['B01'], slot: 'postVehicle', create: (ctx) => (sys = new LakeCity(ctx)) });

// ─────────────────────────────── Teleport → places ───────────────────────────────
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  void ctx;
  const L = lakeLayout(CONFIG.game.seed);
  const M = L.marina;
  const H = L.harbour;
  const T = L.terminal;
  const out: PlaceDef[] = [
    {
      id: `${NAME}.marina`,
      name: 'Marina',
      icon: '⛵',
      category: 'city',
      feature: NAME,
      ax: M.gangX + 4,
      az: M.shoreMin - 16,
      ring: 0,
      blurb: '24 boats on floating docks, and the fuel dock: one hit and it chains for 15 s',
      arrive: { heading: 180 },
    },
    {
      id: `${NAME}.harbour`,
      name: 'Harbour',
      icon: '🏗️',
      category: 'city',
      feature: NAME,
      ax: H.view.ax,
      az: H.view.az,
      ay: DECK.quay + 0.6,
      ring: 0,
      blurb: 'three 60 m gantry cranes in a row: knock one over and they fall like dominoes',
      arrive: { heading: 90 },
    },
    {
      id: `${NAME}.ferry`,
      name: 'Ferry Terminal',
      icon: '⛴️',
      category: 'city',
      feature: NAME,
      ax: T.ax,
      az: T.zPlaza + 10,
      ay: DECK.terminal + 0.6,
      ring: 0,
      blurb: 'the Halcyon ferry: turbo down the pier and launch off the ramp as it pulls out',
      arrive: { heading: 180 },
    },
  ];
  // the promenade beach east of the city (C04 sunbathers + volleyball, streamed by the beaches module)
  const bx = CONFIG.world.cityBounds.maxX + 420;
  out.push({ id: `${NAME}.beach`, name: 'East Promenade Beach', icon: '🏖️', category: 'city', feature: NAME, ax: bx, az: (southShoreZ(bx) + 306) / 2, ring: 0, blurb: 'a kilometre of sand under the sea wall: towels, umbrellas and a volleyball game', arrive: { heading: 180 } });
  const fb = sys?.beaches?.nearest(1e9, 1e9, 'far');
  if (fb) out.push({ id: `${NAME}.farbeach`, name: 'Far Shore Beach', icon: '🏖️', category: 'city', feature: NAME, ax: fb.view.ax, az: fb.view.az, ring: 0, blurb: 'the beach by the far ferry landing, looking back at the city', arrive: { heading: fb.view.heading } });
  const far = sys?.ferries?.farPlace();
  if (far) out.push({ id: `${NAME}.farshore`, name: 'Far Shore Ferry', icon: '⛴️', category: 'city', feature: NAME, ax: far.ax, az: far.az, ay: DECK.terminal + 0.6, ring: 0, blurb: 'the ferry landing across the Halcyon Sea', arrive: { heading: far.heading } });
  return out;
}, { feature: NAME }));

// ─────────────────────────────── video-maker commands ───────────────────────────────
const need = (): LakeCity | null => (sys && sys.S ? sys : null);
const NOT_YET = 'error: Lake City is not built yet (start driving first)';

registerAgentCommand(
  'cranes',
  (args, raw, ctx) => {
    // T1 hook (HEALTH-712): Y06's wrecking-ball cranes shared this word: its sub-commands go to 'crane'
    if (/^(go|crawler|tower|spawn|aim|swing|pump|cable|hook|cut|release|drop|lift|exit|out|stats|status)$/.test(args[0] ?? '') && ctx.commands.has('crane')) return ctx.commands.exec(`crane ${raw.trim().replace(/^\S+\s*/, '')}`);
    const s = need();
    if (!s?.harbour) return NOT_YET;
    const H = s.harbour;
    const w = args[0] ?? '';
    if (w === 'reset' || w === 'restore') {
      H.restoreAll();
      return 'cranes and containers restored';
    }
    if (w === 'topple' || w === 'push' || w === 'fall') {
      const n = Math.max(1, Math.min(3, parseInt(args[1] ?? '1', 10) || 1));
      const dirW = args.find((a) => a === 'east' || a === 'west');
      const dir = dirW === 'east' ? 1 : dirW === 'west' ? -1 : 0;
      const c = H.cranes[n - 1];
      if (!c) return 'error: no such crane';
      return H.topple(c, dir, 0.22) ? `crane ${n} is going over ${dir > 0 ? 'east' : dir < 0 ? 'west' : 'toward the others'}: dominoes` : `crane ${n} is already down`;
    }
    const st = H.states();
    return `cranes: ${st.map((c) => `#${c.crane} ${c.state}${c.state === 'toppling' ? ` ${c.deg}°` : ''}`).join(' · ')} · containers spilled from ${H.stats.spilled}/6 blocks · ${H.stats.toppled} toppled\ncranes reset · cranes topple [1|2|3] [east|west]`;
  },
  'cranes [reset | topple [1|2|3] [east|west]] · the 3 harbour gantry cranes (B01): state, restore, or push one over (the next ones follow like dominoes)',
  { feature: NAME },
);

registerAgentCommand(
  'ferry',
  (args) => {
    const s = need();
    if (!s?.ferries) return NOT_YET;
    const F = s.ferries;
    const w = args[0] ?? '';
    if (w === 'go' || w === 'now' || w === 'depart') return F.go(3);
    if (w === 'board' || w === 'ride') return F.board();
    if (w === 'sink' || w === 'kill') {
      let best = null as (typeof F.slots)[number] | null;
      let bd = Infinity;
      const cam = s.S!.ctx.engine.camera.position;
      for (const sl of F.slots) {
        if (sl.dead || !sl.seen) continue;
        const d = sl.pos.distanceTo(cam);
        if (d < bd) {
          bd = d;
          best = sl;
        }
      }
      if (!best) return 'error: no ferry in view (ferry go, then wait for it)';
      F.kill(best, null);
      return `ferry ${best.k + 1} is going down ${Math.round(bd)} m away`;
    }
    const i = F.info();
    const n = i.nearest;
    return [
      `Halcyon ferry: ${i.slots} ferries on a ${(i.lane / 1000).toFixed(1)} km lane · next departure in ${i.nextS} s · linkspan ${i.link}°`,
      n ? `nearest: ferry ${n.k} ${n.phase}, ${n.distM} m from the camera, ${n.arcKm} km along the lane` : 'no ferry yet',
      `far shore landing: ${i.far ?? 'none (the ferries turn around offshore)'} · departures ${F.stats.departures} · sunk ${F.stats.sunk}`,
      'ferry go · ferry board · ferry sink  (no SH01 ships yet: the local Halcyon ferry runs the line)',
    ].join('\n');
  },
  'ferry [go | board | sink] · the Halcyon car ferry (B01): where it is and the next departure; go = the next departure leaves now; board = put you on the deck of the one at the terminal; sink = sink the nearest one in view',
  { feature: NAME },
);

registerAgentCommand(
  'marina',
  (args) => {
    const s = need();
    if (!s?.marina) return NOT_YET;
    const M = s.marina;
    const w = args[0] ?? '';
    if (w === 'fuel' || w === 'ignite' || w === 'chain') return M.ignite(null) ? 'the fuel dock is going up: 9 blasts over 15 s, each one sinking the nearest boats' : `the fuel dock is ${M.fuelState}`;
    if (w === 'reset' || w === 'restore') {
      M.restoreAll();
      return 'marina restored: boats afloat, docks fixed, tanks full';
    }
    if (w === 'sink') {
      const n = Math.max(1, Math.min(24, parseInt(args[1] ?? '3', 10) || 3));
      const S = s.S!;
      const p = new THREE.Vector3(S.rx + S.L.marina.fingers[1] - S.ax, 0, S.rz + S.L.marina.fingerZ0 + 45 - S.az);
      return `${M.sinkNearest(p, n, 400, 'command')} boats sinking`;
    }
    return `marina: ${M.afloat} boats afloat, ${M.stats.sunk} sunk, ${M.stats.docksBroken} dock sections broken · fuel dock ${M.fuelState} (${M.stats.blasts} blasts)\nmarina fuel · marina sink [n] · marina reset`;
  },
  'marina [fuel | sink [n] | reset] · the marina (B01): boats afloat / sunk; fuel = set off the fuel-dock chain (9 blasts over 15 s); sink = sink n boats; reset',
  { feature: NAME },
);

registerAgentCommand(
  'beaches',
  (args, _raw, ctx) => {
    const s = need();
    const B = s?.beaches;
    if (!s || !B) return NOT_YET;
    const w = (args[0] ?? '').toLowerCase();
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fx = f.x + o.x, fz = f.z + o.z;
    if (!B.ready) return `scanning the shoreline… ${B.strips.length} beach strips so far`;
    if (w === 'off' || w === 'empty') {
      s.beachesOff = true;
      B.clear();
      return 'beach crowds off (beaches on brings them back)';
    }
    if (w === 'on') {
      s.beachesOff = false;
      B.update(fx, fz, false);
      return `beach crowds on: ${B.active} strips populated near you`;
    }
    if (w === 'go' || w === 'tp') {
      const q = args.slice(1).join(' ').toLowerCase();
      const n = parseInt(q, 10);
      const b = Number.isFinite(n) ? B.strips[n] : B.nearest(fx, fz, q || undefined);
      if (!b) return `error: no beach "${q}" (beaches lists them)`;
      ctx.commands.run(`teleport at ${b.view.ax.toFixed(1)} ${b.view.az.toFixed(1)} heading ${Math.round(b.view.heading)}`);
      return `teleported to ${b.name} #${b.i}: sunbathers facing the sea${b.radius > 60 ? ', a volleyball game somewhere on the sand' : ''}`;
    }
    const lines = B.strips.map((b) => `#${b.i} ${b.name} · ${Math.round(b.radius * 2)} m · ${(len2(b.cx - fx, b.cz - fz) / 1000).toFixed(1)} km · ${b.area >= 0 ? 'crowd IN' : 'empty'}`);
    lines.unshift(`${B.strips.length} Halcyon beach strips, ${B.active} populated (within ${CFG.beachAdd} m)${s.beachesOff ? ' · OFF' : ''}`);
    lines.push('beaches go [n | east | west | cove | sands | far] · beaches off | on');
    return lines.join('\n');
  },
  'beaches [go n|name | off | on] · B01 beach crowds on the Halcyon shore (C04 sunbathers + volleyball): list the strips, teleport onto one (east, west, cove, sands, far), or empty them',
  { feature: NAME }, // no 'beach' alias: SH02's ship verb owns `beach`
);

registerAgentCommand(
  'lakecity',
  () => {
    const s = need();
    const L = lakeLayout(CONFIG.game.seed);
    const lines = [
      `Lake City (B01) · the start city on the Halcyon Sea · marina ${Math.round(L.marina.x0)}..${Math.round(L.marina.x1)}, harbour ${Math.round(L.harbour.x0)}..${Math.round(L.harbour.x1)}, ferry terminal x ${Math.round(L.terminal.ax)} (absolute)`,
      'places: teleport marina · teleport harbour · teleport ferry · teleport farshore',
    ];
    if (s?.marina && s.harbour && s.ferries) {
      lines.push(`boats afloat ${s.marina.afloat}/24 · fuel ${s.marina.fuelState} · cranes ${s.harbour.states().map((c) => c.state).join('/')} · next ferry in ${s.ferries.info().nextS} s`);
    } else lines.push('not built yet (start driving)');
    return lines.join('\n');
  },
  'lakecity · the Lake City waterfront (B01): places and live state of the marina, cranes and ferry',
  { feature: NAME, aliases: ['waterfront'] },
);

registerAgentState(NAME, () => {
  const s = need();
  if (!s?.marina || !s.harbour || !s.ferries) return { built: false };
  const fi = s.ferries.info();
  return {
    built: true,
    boats: { afloat: s.marina.afloat, sunk: s.marina.stats.sunk },
    docksBroken: s.marina.stats.docksBroken,
    fuel: { state: s.marina.fuelState, blasts: s.marina.stats.blasts },
    cranes: s.harbour.states().map((c) => c.state),
    containers: { blocksSpilled: s.harbour.stats.spilled, pool: s.harbour.stats.poolUsed },
    ferry: { next: fi.nextS, nearest: fi.nearest, sunk: s.ferries.stats.sunk, link: fi.link },
    beaches: { strips: s.beaches?.strips.length ?? 0, populated: s.beaches?.active ?? 0 },
  };
});

registerCodex({
  id: 'B01',
  title: 'Lake City',
  pitch: 'Your start: a pastel city on a 25 km freshwater sea, with a marina, a harbour, a ferry to ram and beaches full of sunbathers who film every disaster.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'Nothing new: Tab → Teleport → Cities → Marina / Harbour / Ferry Terminal / East Promenade Beach. Near the terminal: the ⛴️ Board button.',
    pad: 'Nothing new: GOD → Teleport → Cities → Marina / Harbour / Ferry Terminal.',
    phone: 'Nothing new: ☰ GOD → Teleport → Cities → Marina. Near the terminal: tap ⛴️ Board the ferry.',
  },
  tryIt: 'day; teleport harbour; fly jumbo agl 40 speed 120 target harbour in 10',
});
