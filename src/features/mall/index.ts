/**
 * T5-N05 · Galleria (feature `mall`, slot postVehicle, `ctx.features.mall`): a three-floor megamall you drive straight
 * through. The flagship stands on the merged city cells beside Vertigo (its main doors face the garage hub): 64 glass
 * shop fronts (D06), mezzanine walkways on D03 columns, criss-cross escalators, glass bridges, exterior service ramps,
 * a glass barrel vault (8 D03 bays, 600 panes that rain into the atrium), a fountain, a carousel, a food court, the
 * anchor store, cart corrals, a 28 m festive tree that topples and sheds its baubles, and the LOCKDOWN: alarm, red
 * strobes, sprinklers (wet floors), steel shutters rolling down: get out under the last one.
 * Files: gen.ts (pure layouts) · geo.ts · shell.ts · atlas.ts · cutaway.ts · props.ts · tree.ts · Mall.ts · sound.ts ·
 * config.ts · index.ts (system, commands, places, god items, codex, state).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { CONFIG } from '../../config';
import { ICE_HOOK } from '../thinice/hook';
import { MALL } from './config';
import { CUT } from './cutaway';
import { flagshipLayout, highwayLayout } from './gen';
import { MALL_TYPE, MALL_X, MALL_Z, SITE_HX, SITE_HZ, mallSitesInRect, siteToAbs } from './sites';
import { registerStructureBuilder, type StructureInstance } from '../structures/Streamer';
import { guaranteedStructureSites } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { hash32 } from '../../core/rng';
import { Mall } from './Mall';
import { Props } from './props';
import { MallSound } from './sound';

const NAME = 'mall';

declare module '../../core/events' {
  interface GameEvents {
    /** A lockdown started / ended. */
    'mall.lockdown': { mall: string; on: boolean };
    /** The player got out under a closing shutter (gap m between the shutter and the roof, speed m/s). */
    'mall.escape': { mall: string; gap: number; speed: number };
    /** The festive tree started to topple. */
    'mall.tree': { mall: string };
    /** Something landed in the fountain. */
    'mall.geyser': { mall: string };
  }
}

/** Public API (ctx.features.mall). */
export interface MallApi {
  readonly count: number;
  /** Lockdown of the nearest mall (or the flagship). */
  lockdown(): string;
  /** Topple the nearest festive tree away from the player. */
  toppleTree(): string;
  /** Drop the nearest vault (wave from one end). */
  dropVault(): string;
  /** Rebuild every mall (glass, structure, props, tree). */
  reset(): string;
  /** Is this LOCAL point inside a mall building? */
  isInside(p: THREE.Vector3): boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    mall: MallApi;
  }
}

const _f = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _l = new THREE.Vector3();

interface Corral {
  root: THREE.Group;
  props: Props;
  alive: boolean;
}

class MallSystem implements FeatureSystem, MallApi {
  readonly name = NAME;
  malls: Mall[] = [];
  flagship: Mall | null = null;
  readonly sound: MallSound;
  private offs: (() => void)[] = [];
  private gripPrev: ((x: number, y: number, z: number, mass: number) => number) | null = null;
  private readonly gripFn = (x: number, y: number, z: number, mass: number): number => this.gripAt(x, y, z, mass);
  corrals: Corral[] = [];
  private lastMode = 'car';

  constructor(private ctx: GameContext) {
    this.sound = new MallSound(ctx);
  }

  get count(): number {
    return this.malls.length;
  }

  init(): void {
    const ctx = this.ctx;
    try {
      const m = new Mall(ctx, flagshipLayout(CONFIG.game.seed), this.sound);
      m.build();
      this.malls.push(m);
      this.flagship = m;
    } catch (err) {
      console.warn('[mall] flagship build failed', err);
    }
    this.hookGrip();
    this.offs.push(
      ctx.events.on('damage.hit', (e) => {
        const i = e.input;
        if (i.kind !== 'explosion' || !i.position) return;
        for (const m of this.malls) {
          if (m.onBlast(i.position, i.radius) && !m.lockOn && m.dist < 400) m.startLockdown();
        }
      }),
      ctx.events.on('damage.restored', (e) => {
        for (const m of this.malls) {
          if (e.near) {
            m.toMall(e.near, _l);
            if (Math.abs(_l.x) > m.m.hx + (e.radius ?? 100) || Math.abs(_l.z) > m.m.hz + (e.radius ?? 100)) continue;
          }
          m.reset();
        }
      }),
      ctx.events.on('carReset', () => {
        for (const m of this.malls) if (m.lockOn && m.dist > 200) m.stopLockdown();
      }),
    );
  }

  /** Wet mall floors: chained onto T6's thin-ice grip hook (the vehicle reads it per wheel). */
  private hookGrip(): void {
    if (ICE_HOOK.gripAt === this.gripFn) return;
    this.gripPrev = ICE_HOOK.gripAt;
    ICE_HOOK.gripAt = this.gripFn;
  }

  private gripAt(x: number, y: number, z: number, mass: number): number {
    for (const m of this.malls) {
      if (!m.wet) continue;
      _l.set(x, y, z);
      m.toMall(_l, _l);
      if (Math.abs(_l.x) < m.m.hx && Math.abs(_l.z) < m.m.hz && _l.y > -1 && _l.y < m.m.floors * m.m.FH) return MALL.lockdown.grip;
    }
    return this.gripPrev ? this.gripPrev(x, y, z, mass) : 0;
  }

  nearest(): Mall | null {
    let best: Mall | null = null;
    for (const m of this.malls) if (!best || m.dist < best.dist) best = m;
    return best ?? this.flagship;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (ICE_HOOK.gripAt !== this.gripFn) this.hookGrip();
    const act = ctx.control?.active ?? null;
    const focus = act?.focus ?? null;
    const mode = (ctx.game.mode as string) ?? 'car';
    this.lastMode = mode;
    let vel: THREE.Vector3 | null = null;
    if (mode === 'car' && ctx.vehicle.active) vel = _vel.copy(ctx.vehicle.state.velocity);
    if (focus) _f.copy(focus);
    let inside: Mall | null = null;
    for (const m of this.malls) {
      m.track(focus ? _f : null, vel, dt);
      m.update(dt, mode);
      if (m.inside) inside = m;
    }
    CUT.uMallTime.value += dt;
    if (inside && focus) {
      // the cutaway capsule: from just over the player to the camera, cutting what is above the player's floor
      CUT.uCutA.value.set(_f.x, _f.y + 0.6, _f.z);
      CUT.uCutB.value.copy(ctx.engine.camera.position);
      const floorY = Math.floor(Math.max(0, inside.py + 0.5) / inside.m.FH) * inside.m.FH;
      CUT.uCutY.value = inside.root.position.y + floorY + 2.4;
    } else CUT.uCutY.value = 1e5;
    for (const c of this.corrals) {
      if (!c.alive) continue;
      if (focus) {
        _l.copy(_f).sub(c.root.position);
        if (_l.x * _l.x + _l.z * _l.z < 900 && vel) c.props.hit(_l.x, _l.y, _l.z, vel.x, vel.y, vel.z, 2.2);
      }
      c.props.update(dt);
    }
  }

  // ── API
  lockdown(): string {
    const m = this.nearest();
    return m ? m.startLockdown() : 'error: no mall built';
  }

  toppleTree(): string {
    const m = this.nearest();
    if (!m || !m.tree || !m.m.tree) return 'error: no festive tree nearby';
    if (!m.tree.standing) return `the ${m.m.name} tree is already down (mall reset puts it back)`;
    let dx = m.m.tree.x - m.px, dz = m.m.tree.z - m.pz;
    if (m.dist > 80 || dx * dx + dz * dz < 1) {
      dx = 0;
      dz = 1;
    }
    m.toppleTree(dx, dz);
    return `🎄 ${m.m.name}: the 28 m tree topples away from you (≈ ${MALL.treeFall} s), ${m.tree.n} glass baubles let go when it lands`;
  }

  dropVault(): string {
    const m = this.nearest();
    return m ? m.dropVault(m.pz > 0 ? 1 : -1) : 'error: no mall built';
  }

  reset(): string {
    for (const m of this.malls) m.reset();
    for (const c of this.corrals) this.removeCorral(c);
    this.corrals.length = 0;
    return `♻️ ${this.malls.length} mall${this.malls.length === 1 ? '' : 's'} rebuilt: glass, columns, walkways, vault, props, tree, shutters`;
  }

  isInside(p: THREE.Vector3): boolean {
    for (const m of this.malls) {
      m.toMall(p, _l);
      if (Math.abs(_l.x) < m.m.hx && Math.abs(_l.z) < m.m.hz && _l.y > -1 && _l.y < m.m.floors * m.m.FH + m.m.vaultH) return true;
    }
    return false;
  }

  /** A 30-cart corral at a LOCAL point (yaw: the row direction). */
  spawnCorral(at: THREE.Vector3, yaw: number): Corral {
    const ctx = this.ctx;
    while (this.corrals.length >= 6) this.removeCorral(this.corrals.shift()!);
    const root = new THREE.Group();
    root.name = 'mall-corral';
    root.userData.owner = 'mall';
    root.position.copy(at);
    ctx.engine.scene.add(root);
    const props = new Props(root, 32, {
      ground: (x, z) => {
        try {
          return ctx.world.groundHeightAt(root.position.x + x, root.position.z + z) - root.position.y;
        } catch {
          return 0;
        }
      },
    });
    const c = Math.cos(yaw), s = Math.sin(yaw);
    for (let k = 0; k < 30; k++) {
      const row = k % 3, j = Math.floor(k / 3);
      const lx = (row - 1) * 1.2, lz = j * 0.42 - 2;
      const x = lx * c + lz * s, z = -lx * s + lz * c;
      let gy = 0;
      try {
        gy = ctx.world.groundHeightAt(at.x + x, at.z + z) - at.y;
      } catch {
        /* none */
      }
      props.add('cart', x, gy, z, yaw);
    }
    const corral: Corral = { root, props, alive: true };
    this.corrals.push(corral);
    return corral;
  }

  removeCorral(c: Corral): void {
    if (!c.alive) return;
    c.alive = false;
    c.props.dispose();
    c.root.removeFromParent();
    const i = this.corrals.indexOf(c);
    if (i >= 0) this.corrals.splice(i, 1);
  }

  /** S01 builder: a highway mall for this site (sliced), with its parking deck. */
  *buildSite(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const ctx = this.ctx;
    const p = siteToAbs(site, MALL_X, MALL_Z, { x: 0, z: 0 });
    const winter = new Date().getMonth() === 11 || /alp|snow|tundra|ice|glac|taiga|winter|polar/i.test(site.biome ?? '');
    const lot = { x0: -SITE_HX + 5 - MALL_X, x1: SITE_HX - 5 - MALL_X, z0: -SITE_HZ + 5 - MALL_Z, z1: SITE_HZ - 5 - MALL_Z };
    const L = highwayLayout(`hw-${site.key}`, site.name, p.x, site.ay, p.z, site.yaw, hash32(site.seed, 0x6a12), winter, lot, 900);
    L.lotHole = { x: SITE_HX - 30 - MALL_X, z: -SITE_HZ + 34 - MALL_Z, hx: 26, hz: 28 };
    const mall = new Mall(ctx, L, this.sound);
    let ok = false;
    let deck: string | null = null;
    try {
      yield* mall.buildSteps();
      this.malls.push(mall);
      // the 4-floor parking deck at the far corner of the lot (T5-N02 town deck)
      const park = ctx.features.parking;
      if (park) {
        const d = siteToAbs(site, SITE_HX - 30, -SITE_HZ + 34, { x: 0, z: 0 });
        try {
          deck = park.addDeckAbs(`mall-${site.key}`, `${site.name} car park`, d.x, d.z, site.ay - 0.1, site.yaw, hash32(site.seed, 0x6a13), 4);
        } catch {
          deck = null;
        }
      }
      ok = true;
      const self = this;
      return {
        root: mall.root,
        setHidden: (on: boolean) => mall.setHidden(on),
        dispose() {
          if (deck) ctx.features.parking?.remove(deck);
          self.dropMall(mall);
        },
      };
    } finally {
      if (!ok) mall.dispose();
    }
  }

  dropMall(m: Mall): void {
    const i = this.malls.indexOf(m);
    if (i >= 0) this.malls.splice(i, 1);
    m.dispose();
  }

  /** Highway-mall sites known around the focus (cachedOnly: never places a cell), nearest first. */
  knownSites(r = 60000): { site: StructureSite; dist: number }[] {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fx = f.x + ctx.origin.offset.x, fz = f.z + ctx.origin.offset.z;
    let list: StructureSite[] = [];
    try {
      list = mallSitesInRect(fx - r, fz - r, fx + r, fz + r, [], true);
      const seen = new Set(list.map((s) => s.key));
      for (const g of guaranteedStructureSites()) if (g.type === MALL_TYPE && !seen.has(g.key)) list.push(g);
    } catch {
      return [];
    }
    return list.map((site) => ({ site, dist: Math.sqrt((site.ax - fx) ** 2 + (site.az - fz) ** 2) })).sort((a, b) => a.dist - b.dist);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (ICE_HOOK.gripAt === this.gripFn) ICE_HOOK.gripAt = this.gripPrev;
    for (const m of this.malls) m.dispose();
    this.malls.length = 0;
    for (const c of [...this.corrals]) this.removeCorral(c);
    this.sound.dispose();
    CUT.uCutY.value = 1e5;
    CUT.uStrobe.value = 0;
  }
}

let sys: MallSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T5-N05'],
  slot: 'postVehicle',
  order: 8,
  create(ctx) {
    gctx = ctx;
    const s = new MallSystem(ctx);
    sys = s;
    ctx.ui.addButton({
      id: 'mall.lockdown', slot: 'context', label: 'LOCKDOWN', icon: '🚨', modes: ['car', 'foot'], priority: 3,
      visible: () => {
        const m = sys?.nearest();
        return !!m && m.inside && !m.lockOn;
      },
      onPress: () => toast(ctx, sys?.lockdown() ?? ''),
    });
    ctx.ui.addButton({
      id: 'mall.tree', slot: 'context', label: 'TREE', icon: '🎄', modes: ['car', 'foot'], priority: 4,
      visible: () => {
        const m = sys?.nearest();
        if (!m || !m.tree || !m.tree.standing || !m.m.tree) return false;
        const dx = m.m.tree.x - m.px, dz = m.m.tree.z - m.pz;
        return dx * dx + dz * dz < 1600 && Math.abs(m.py) < 8;
      },
      onPress: () => toast(ctx, sys?.toppleTree() ?? ''),
    });
    return s;
  },
});

const toast = (ctx: GameContext, text: string): void => {
  if (text) ctx.events.emit('toast', { text });
};

// ─────────────────────────────── S01 builder (highway malls) ───────────────────────────────
function* none(): Generator<void, StructureInstance | null, void> {
  return null;
}
registerStructureBuilder(MALL_TYPE, {
  viewDistance: () => MALL.buildR * (gctx?.quality.level === 'low' ? 0.7 : 1),
  build: (site: StructureSite) => (sys ? sys.buildSite(site) : none()),
});

/** Place of a highway mall site: in front of its south doors, facing in. */
function hwPlace(site: StructureSite): { ax: number; az: number; ay: number; heading: number } {
  const p = siteToAbs(site, MALL_X, MALL_Z + 64 + 14, { x: 0, z: 0 });
  // facing −Z of the site frame (into the doors)
  const hx = -Math.sin(site.yaw), hz = -Math.cos(site.yaw);
  return { ax: p.x, az: p.z, ay: site.ay + 0.2, heading: ((Math.atan2(hx, -hz) * 180) / Math.PI + 360) % 360 };
}

// ─────────────────────────────── places ───────────────────────────────
function placesOf(m: Mall): { doors: ReturnType<Mall['placeAbs']>; atrium: ReturnType<Mall['placeAbs']>; roof: ReturnType<Mall['placeAbs']>; approach: ReturnType<Mall['placeAbs']> } {
  const L = m.m;
  return {
    doors: m.placeAbs(0, 0.05, L.hz + 13, 0, -1),
    atrium: m.placeAbs(3, L.FH + 0.1, L.hole1 + 5, 0, -1),
    roof: m.placeAbs(L.aw + 6, L.floors * L.FH + 0.1, L.al + 8, 0, -1),
    approach: m.placeAbs(0, 0, L.hz + 420, 0, -1),
  };
}

registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      const f = sys?.flagship;
      if (!f) return [];
      const p = placesOf(f);
      return [
        { id: 'mall-galleria-doors', name: 'Galleria (main doors)', icon: '🛍️', category: 'city', feature: NAME, ax: p.doors.ax, az: p.doors.az, ay: p.doors.ay, blurb: 'The megamall\'s glass doors ahead: drive straight down the atrium', arrive: { heading: p.doors.heading } },
        { id: 'mall-galleria-atrium', name: 'Galleria (atrium, 2nd floor)', icon: '🛍️', category: 'city', feature: NAME, ax: p.atrium.ax, az: p.atrium.az, ay: p.atrium.ay, blurb: 'On the escalator landing over the atrium, the tree and the fountain below', arrive: { heading: p.atrium.heading } },
        { id: 'mall-galleria-roof', name: 'Galleria (roof)', icon: '🛍️', category: 'city', feature: NAME, ax: p.roof.ax, az: p.roof.az, ay: p.roof.ay, blurb: 'Beside the glass vault: it will not hold a car', arrive: { heading: p.roof.heading } },
        { id: 'mall-galleria-approach', name: 'Galleria (air approach)', icon: '✈️', category: 'city', feature: NAME, ax: p.approach.ax, az: p.approach.az, blurb: 'Lined up with the glass vault, 90 m up', arrive: { heading: p.approach.heading, agl: 90 } },
        ...hwPlaces(),
      ];
    },
    { feature: NAME },
  ),
);

function hwPlaces(): PlaceDef[] {
  const s = sys;
  if (!s) return [];
  const k = s.knownSites(40000);
  if (!k.length) return [];
  const n = hwPlace(k[0].site);
  return [{ id: 'mall-nearest', name: 'Nearest highway mall', icon: '🛍️', category: 'site', feature: NAME, ax: n.ax, az: n.az, ay: n.ay, blurb: `${k[0].site.name} · ${(k[0].dist / 1000).toFixed(1)} km`, arrive: { heading: n.heading } }];
}

registerTargetProvider((words) => {
  const f = sys?.flagship;
  if (!f) return null;
  const q = words.join(' ').trim().replace(/^the /, '');
  if (!['galleria', 'mall', 'shopping mall', 'megamall', 'vault', 'glass vault', 'mall vault', 'festive tree', 'christmas tree'].includes(q)) return null;
  const m = sys?.nearest() ?? f;
  if (q.includes('tree') && m.m.tree) {
    const p = m.placeAbs(m.m.tree.x, 0, m.m.tree.z, 0, 1);
    return { x: p.ax, z: p.az, name: `${m.m.name} festive tree` };
  }
  return { x: m.m.ax, z: m.m.az, name: m.m.name };
}, NAME);

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'mall [list | go doors|atrium|roof|deck|nearest | lockdown | tree | vault | carts | reset | info] · Galleria: a three-floor megamall you can drive through (beside Vertigo, its doors face the garage) · ' +
  'go doors = in the street facing the main glass doors (gas: through them and down the atrium) · go atrium = on the 2nd-floor escalator landing over the atrium · go roof = on the roof beside the glass vault · go deck = 90 m up, lined up with the vault (for a plane run) · ' +
  'lockdown = alarm + red strobes + sprinklers (wet floors) + 14 entrance and 64 shop shutters rolling down over 6 s (entrances last): get out under one (< 30 cm = slow-mo) · tree = the 28 m festive tree topples away from you, its 300 glass baubles bounce and burst · vault = the glass barrel vault lets go bay by bay (600 panes rain into the atrium) · carts = a 30-cart corral 12 m ahead · reset = rebuild everything';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the mall feature is not running';
    const sub = (args[0] ?? 'list').toLowerCase();
    const m = s.nearest();
    if (sub === 'go' || sub === 'tp') {
      const where = (args[1] ?? 'doors').toLowerCase();
      if (!s.flagship) return 'error: the Galleria is not built';
      if (where === 'nearest' || where === 'highway') {
        const k = s.knownSites(60000);
        if (!k.length) return 'error: no highway mall known within 60 km (the lattice settles as you travel)';
        const p = hwPlace(k[0].site);
        return `${ctx.commands.exec(`teleport at ${p.ax.toFixed(1)} ${p.az.toFixed(1)} heading ${p.heading.toFixed(0)}`)} · ${k[0].site.name} (${(k[0].dist / 1000).toFixed(1)} km): its doors ahead, the 900-car lot to the right`;
      }
      const id = where === 'atrium' || where === 'inside' ? 'mall-galleria-atrium' : where === 'roof' ? 'mall-galleria-roof' : where === 'deck' || where === 'approach' || where === 'air' ? 'mall-galleria-approach' : 'mall-galleria-doors';
      return ctx.commands.exec(`teleport ${id}`);
    }
    if (sub === 'lockdown' || sub === 'alarm') return s.lockdown();
    if (sub === 'tree' || sub === 'topple') return s.toppleTree();
    if (sub === 'vault' || sub === 'roof' || sub === 'drop') return s.dropVault();
    if (sub === 'reset' || sub === 'rebuild') return s.reset();
    if (sub === 'carts' || sub === 'corral') {
      const f = ctx.control?.active?.focus;
      if (!f) return 'error: nothing in control';
      const e = ctx.engine.camera.matrixWorld.elements;
      const yaw = Math.atan2(-e[8], -e[10]);
      const at = new THREE.Vector3(f.x + Math.sin(yaw) * 12, f.y, f.z + Math.cos(yaw) * 12);
      try {
        at.y = ctx.world.groundHeightAt(at.x, at.z);
      } catch {
        /* keep */
      }
      s.spawnCorral(at, yaw);
      return '🛒 a 30-cart corral 12 m ahead: drive through it';
    }
    if (sub === 'info') {
      if (!m) return 'no mall';
      return JSON.stringify({ id: m.m.id, dist: Math.round(m.dist), inside: m.inside, broken: m.broken, bays: m.bayDown.reduce((a, b) => a + b, 0), tree: m.tree ? (m.tree.standing ? 'standing' : m.tree.state === 1 ? 'falling' : 'down') : null, lockdown: m.lockOn, colliders: m.collidersOn, flung: m.props.flung });
    }
    const far = s.knownSites(60000).slice(0, 4).map((e) => `  · ${e.site.name} (highway mall) · ${(e.dist / 1000).toFixed(1)} km`);
    const lines = s.malls.map((x, i) => `  ${i + 1}. ${x.m.name} (${x.m.kind}) · ${Math.round(x.dist)} m · ${x.m.floors} floors · ${x.m.shops.length} shops · ${x.broken} panes broken${x.lockOn ? ' · 🚨 LOCKDOWN' : ''}`);
    return [`🛍️ ${s.malls.length} mall${s.malls.length === 1 ? '' : 's'} built`, ...lines, ...far, '(mall go doors · mall go nearest · mall lockdown · mall tree · mall vault · mall carts · mall reset)'].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['galleria'] },
);

// ─────────────────────────────── god menu, spawn, codex, state ───────────────────────────────
const run = (cmd: string): void => {
  const r = gctx?.commands.exec(cmd);
  if (gctx && r && !r.startsWith('ok')) toast(gctx, r.split('\n')[0]);
};
registerGodItem({ id: 'mall.vault', tab: 'world', section: 'Destruction', label: 'Drop the Galleria vault', icon: '🛍️', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('mall vault'), command: 'mall vault' });
registerGodItem({ id: 'mall.tree', tab: 'world', section: 'Destruction', label: 'Topple the festive tree', icon: '🎄', feature: NAME, kind: 'button', onPress: () => run('mall tree'), command: 'mall tree' });
registerGodItem({ id: 'mall.lockdown', tab: 'world', section: 'Destruction', label: 'Lockdown', icon: '🚨', feature: NAME, kind: 'button', onPress: () => run('mall lockdown'), command: 'mall lockdown' });
registerGodItem({ id: 'mall.doors', tab: 'world', section: 'Galleria', label: 'Galleria main doors', icon: '🛍️', feature: NAME, kind: 'button', onPress: () => run('mall go doors'), command: 'mall go doors' });
registerGodItem({ id: 'mall.atrium', tab: 'world', section: 'Galleria', label: 'Galleria atrium (2nd floor)', icon: '🛗', feature: NAME, kind: 'button', onPress: () => run('mall go atrium'), command: 'mall go atrium' });
registerGodItem({ id: 'mall.reset', tab: 'world', section: 'Galleria', label: 'Rebuild the malls', icon: '♻️', feature: NAME, kind: 'button', onPress: () => run('mall reset'), command: 'mall reset' });

registerSpawnable({
  id: 'mall.carts', name: 'Shopping carts', icon: '🛒', group: 'Props', feature: NAME, footprint: 4, cost: { bodies: 0, draws: 1 },
  spawn: (at): SpawnHandle | null => {
    if (!sys) return null;
    const c = sys.spawnCorral(at.position, at.yaw);
    return {
      get alive() {
        return c.alive;
      },
      get position() {
        return c.alive ? c.root.position : null;
      },
      despawn: () => sys?.removeCorral(c),
    };
  },
});

registerCodex({
  id: 'T5-N05', title: 'Galleria', category: 'Places', feature: NAME,
  pitch: 'A three-floor megamall you can drive through: glass shop fronts, escalators, a glass vault and a 28 m tree. Trigger the lockdown and race the shutters.',
  controls: {
    pc: 'Drive in through the doors (slow = they slide open, fast = they burst) · up the outside service ramps or an escalator (turbo) · 🚨 LOCKDOWN / 🎄 TREE prompts inside · God ▸ World ▸ Destruction ▸ Drop the vault',
    pad: 'Same: RT through the doors, the context prompt for 🚨 LOCKDOWN / 🎄 TREE, God menu ▸ Destruction',
    phone: 'Gas through the doors · tap 🚨 LOCKDOWN or 🎄 TREE when they show · God ▸ Destruction ▸ Drop the Galleria vault',
  },
  tryIt: 'mall go doors; mall lockdown',
});

registerAgentState(NAME, () => {
  const s = sys;
  if (!s) return null;
  const m = s.nearest();
  return {
    malls: s.malls.length,
    near: m ? { id: m.m.id, dist: Math.round(m.dist), inside: m.inside } : null,
    panesBroken: s.malls.reduce((n, x) => n + x.broken, 0),
    vaultBays: m ? m.bayDown.reduce((a, b) => a + b, 0) : 0,
    tree: m?.tree ? (m.tree.standing ? 'standing' : m.tree.state === 1 ? 'falling' : 'down') : null,
    lockdown: m ? { on: m.lockOn, t: Math.round(m.lockT * 10) / 10, shuttersOpen: m.shuttersOpen, escapes: m.escapes } : null,
    carts: s.corrals.length,
    flung: m ? m.props.flung : 0,
  };
});
