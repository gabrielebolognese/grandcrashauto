/**
 * B12 · Giant mushroom forest (ring 2): the live module of the mushroom biome (def src/terrain/biomes/defs/b12-mushrooms.ts).
 *  - TRAMPOLINE CAPS (bounce.ts): land on a parasol / bell cap and you are thrown back up at 1.12 × your fall + 4 m/s
 *    (≤ 60 m/s): cars hop cap to cap across the canopy, planes skip off them like stones.
 *  - PUFFBALLS (spores.ts): touch one and it pops into a 40 m spore cloud that drifts for 20 s; a pop sets off the
 *    puffballs around it, so a missile through a field swallows the clearing in green-gold smoke.
 *  - THE CAP SLAM: fell a parasol (giant fell): when its cap slams down, a ring shockwave (F02) + a 300 m burst of
 *    glowing spores.
 * Commands: mushrooms, capgarden, elder, puffs · places: Cap Garden, Elder Parasol, Spore Hollow · Codex B12.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { lakesInRect } from '../../terrain/gen/height';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import type { GiantInfo } from '../../terrain/giants/Giants';
import '../../terrain/api';
import '../../terrain/events';
import '../../world/env/api';
import { CapBounce } from './bounce';
import { CFG } from './config';
import { SporeClouds } from './spores';

const NAME = 'mushrooms';
const PUFF = 'mushrooms.puffball';
const MIX = newBiomeMix();
const _p = new THREE.Vector3();
const _c = new THREE.Color(0xc8ff9a);
let idx = -2;

function mushroomsAt(ax: number, az: number): boolean {
  if (idx === -2) idx = biomeIndexOf(NAME);
  if (idx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === idx && m.t + m.u < 0.3;
}
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

class Mushrooms implements FeatureSystem {
  readonly name = NAME;
  readonly bounce: CapBounce;
  readonly spores: SporeClouds;
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  /** Puffball chain queue: LOCAL x, y, z, time left. */
  private chain: number[] = [];
  private readonly nearBuf: number[] = [];
  /** Felled parasols waiting for their cap to land (ABSOLUTE base, dir, height, age). */
  private falls: { ax: number; az: number; dx: number; dz: number; h: number; t: number }[] = [];
  slams = 0;
  private anchor: { x: number; z: number } | null = null;
  private anchorFrom = { x: NaN, z: NaN };
  private hopN = 0;
  private hopT = 0;

  constructor(private ctx: GameContext) {
    this.bounce = new CapBounce(ctx);
    this.spores = new SporeClouds(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    this.spores.build();
    ctx.terrain?.scatterIntercept?.(PUFF, (b) => {
      this.pop(b.x, b.y, b.z, b.scale * b.sy);
      return true;
    });
    this.bounce.onBounce = (x, y, z, speed, plane) => this.onBounce(x, y, z, speed, plane);
    this.offs.push(
      ctx.events.on('giantFall', (e) => {
        if (e.kind !== 'parasol') return;
        const o = ctx.origin.offset;
        this.falls.push({ ax: e.position.x + o.x, az: e.position.z + o.z, dx: e.dirX, dz: e.dirZ, h: e.height, t: 0 });
        if (this.falls.length > 6) this.falls.shift();
      }),
      ctx.events.on('giantImpact', (e) => this.onGiantImpact(e.position)),
    );
  }

  warmup(): void {
    const m = this.spores.material;
    if (m) warmMaterials(this.ctx, [{ material: m, instanced: true }]);
  }

  private readonly hereOut = { x: 0, y: 0, z: 0 };
  here(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.hereOut.x = f.x + this.ctx.origin.offset.x;
    this.hereOut.y = f.y;
    this.hereOut.z = f.z + this.ctx.origin.offset.z;
    return this.hereOut;
  }

  update(dt: number): void {
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = (this.ctx.terrain?.biomeWeightNear?.(NAME, CFG.reach) ?? 0) > 0;
    }
    this.spores.update(dt);
    // the puffball chain
    for (let i = this.chain.length - 4; i >= 0; i -= 4) {
      this.chain[i + 3] -= dt;
      if (this.chain[i + 3] > 0) continue;
      _p.set(this.chain[i], this.chain[i + 1] + 2, this.chain[i + 2]);
      this.chain.splice(i, 4);
      try {
        this.ctx.damage?.apply({ kind: 'explosion', position: _p, radius: 3, impulse: 0, damage: 40, source: 'mushrooms.puff', noDedupe: true, push: false });
      } catch (err) {
        reportError('[mushrooms] puff chain failed', err);
      }
    }
    for (let i = this.falls.length - 1; i >= 0; i--) if ((this.falls[i].t += dt) > 45) this.falls.splice(i, 1);
    if (this.hopT > 0 && (this.hopT -= dt) <= 0) this.hopN = 0;
  }

  postStep(dt: number): void {
    if (this.near) this.bounce.postStep(dt);
  }

  // ─────────────────────────────── puffballs ───────────────────────────────

  /** A puffball popped at a LOCAL base point: a spore cloud + the neighbours go next. */
  pop(x: number, y: number, z: number, scale: number): void {
    const ctx = this.ctx;
    const h = 5 * scale;
    this.spores.spawn(x, y + h * 0.4, z, CFG.spores.radius * Math.min(1.4, 0.6 + scale * 0.35));
    _p.set(x, y + h * 0.5, z);
    ctx.fx.dust(_p, 2.5, _c);
    ctx.events.emit('vibrate', { pattern: 30 });
    // chain: the standing puffballs around it pop a beat later
    const n = ctx.terrain?.scatterNear?.(PUFF, _p, CFG.spores.chainR, this.nearBuf, 12) ?? 0;
    for (let k = 0; k < n && this.chain.length < 4 * 48; k++) {
      const bx = this.nearBuf[k * 5], by = this.nearBuf[k * 5 + 1], bz = this.nearBuf[k * 5 + 2];
      if ((bx - x) * (bx - x) + (bz - z) * (bz - z) < 1) continue;
      let queued = false;
      for (let i = 0; i < this.chain.length; i += 4) if (Math.abs(this.chain[i] - bx) < 0.5 && Math.abs(this.chain[i + 2] - bz) < 0.5) queued = true;
      if (!queued) this.chain.push(bx, by, bz, CFG.spores.chainDelay * (0.5 + Math.random()));
    }
  }

  /** `puffs`: pop the nearest puffball field (within 400 m). */
  puffs(): string {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const n = ctx.terrain?.scatterNear?.(PUFF, f, 400, this.nearBuf, 64) ?? 0;
    if (!n) return 'error: no puffballs within 400 m (biome go mushrooms; the fields sit in the clearings)';
    let best = 0, bd = Infinity;
    for (let k = 0; k < n; k++) {
      const d = len2(this.nearBuf[k * 5] - f.x, this.nearBuf[k * 5 + 2] - f.z);
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    const x = this.nearBuf[best * 5], y = this.nearBuf[best * 5 + 1], z = this.nearBuf[best * 5 + 2];
    this.chain.push(x, y, z, 0.05);
    return `popped a puffball ${Math.round(bd)} m away: the field goes up in a chain (${n} puffballs within 400 m)`;
  }

  // ─────────────────────────────── caps ───────────────────────────────

  private onBounce(x: number, y: number, z: number, speed: number, plane: boolean): void {
    const ctx = this.ctx;
    _p.set(x, y, z);
    ctx.fx.dust(_p, Math.min(3, 0.8 + speed / 20), _c);
    this.hopN++;
    this.hopT = 6;
    if (this.hopN >= 2 || speed > 30) ctx.events.emit('toast', { text: `🍄 ${plane ? 'SKIP' : 'BOING'} ×${this.hopN} · ${Math.round(speed)} m/s`, ms: 1200 });
    ctx.events.emit('vibrate', { pattern: 40 });
  }

  private onGiantImpact(pos: THREE.Vector3): void {
    if (!this.falls.length) return;
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    for (let i = 0; i < this.falls.length; i++) {
      const f = this.falls[i];
      if (len2(ax - f.ax, az - f.az) > f.h * 1.3) continue;
      this.falls.splice(i, 1);
      this.slam(f.ax + f.dx * f.h * 0.88, pos.y, f.az + f.dz * f.h * 0.88, f.h);
      return;
    }
  }

  /** The cap hits the ground (ABSOLUTE x/z): shock ring + a 300 m burst of glowing spores, small mushrooms flattened. */
  slam(ax: number, y: number, az: number, h: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const lx = ax - o.x, lz = az - o.z;
    const gy = ctx.terrain ? ctx.terrain.heightAt(lx, lz) : y;
    _p.set(lx, gy + 2, lz);
    this.slams++;
    try {
      ctx.features.shockwave?.spawn({ position: _p, tier: h > 300 ? 'large' as never : 'medium' as never, reach: Math.min(600, 180 + h), source: 'mushrooms.slam', damage: false });
    } catch {
      /* optional */
    }
    const R = CFG.spores.slamR * Math.min(1.5, 0.6 + h / 400);
    this.spores.spawn(lx, gy, lz, R, 30);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + 0.4;
      this.spores.spawn(lx + Math.cos(a) * R * 0.9, gy, lz + Math.sin(a) * R * 0.9, R * 0.6, 26);
    }
    ctx.fx.dust(_p, 6, _c);
    // the small mushrooms around are flattened (scatter breaks through D01), puffballs inside go too
    try {
      ctx.damage?.apply({ kind: 'explosion', position: _p, radius: Math.min(150, R), impulse: 0, damage: 30, source: 'mushrooms.slam', noDedupe: true, push: false });
    } catch {
      /* optional */
    }
    ctx.events.emit('toast', { text: '🍄 CAP SLAM', ms: 1800 });
  }

  // ─────────────────────────────── places ───────────────────────────────

  anchorNow(): { x: number; z: number } | null {
    const p = this.here();
    if (this.anchor && len2(p.x - this.anchorFrom.x, p.z - this.anchorFrom.z) < 5000) return this.anchor;
    this.anchorFrom.x = p.x;
    this.anchorFrom.z = p.z;
    if (mushroomsAt(p.x, p.z)) this.anchor = { x: p.x, z: p.z };
    else {
      const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
      this.anchor = s ? { x: s.ax, z: s.az } : null;
    }
    return this.anchor;
  }

  /** Mushroom giants around the anchor (parasols / bells), nearest first. */
  giants(kind: 'parasol' | 'bellcluster' | 'any', n = 60): GiantInfo[] {
    const G = this.ctx.terrain?.giants;
    const a = this.anchorNow();
    if (!G || !a) return [];
    try {
      G.ensureAround(a.x, a.z);
    } catch {
      /* best effort */
    }
    return G.list(n, a.x, a.z).filter((g) => (kind === 'any' ? g.kind === 'parasol' || g.kind === 'bellcluster' : g.kind === kind) && g.state === 'standing' && mushroomsAt(g.ax, g.az));
  }

  elder(): GiantInfo | null {
    const G = this.ctx.terrain?.giants;
    const a = this.anchorNow();
    if (!G || !a) return null;
    try {
      G.ensureAround(a.x, a.z);
    } catch {
      /* best effort */
    }
    let best: GiantInfo | null = null;
    let bd = Infinity;
    for (const g of G.list(400, a.x, a.z)) {
      if (g.kind !== 'parasol' || g.height < 400) continue;
      const d = len2(g.ax - a.x, g.az - a.z);
      if (d < bd) {
        bd = d;
        best = g;
      }
    }
    return best;
  }

  /** Two big parasols 150–450 m apart: the hop line (first, next). */
  capLine(): [GiantInfo, GiantInfo] | null {
    const list = this.giants('parasol', 80).filter((g) => g.height > 150);
    for (const a of list) {
      let best: GiantInfo | null = null;
      let bd = Infinity;
      for (const b of list) {
        if (b === a) continue;
        const d = len2(b.ax - a.ax, b.az - a.az);
        if (d > 150 && d < 450 && d < bd && Math.abs(b.height - a.height) < 140) {
          bd = d;
          best = b;
        }
      }
      if (best) return [a, best];
    }
    return null;
  }

  sporeHollow(): { x: number; z: number; r: number } | null {
    const a = this.anchorNow();
    if (!a) return null;
    let best: { x: number; z: number; r: number } | null = null;
    let bd = Infinity;
    for (const L of lakesInRect(a.x - 9000, a.z - 9000, a.x + 9000, a.z + 9000, CONFIG.game.seed)) {
      const d = len2(L.x - a.x, L.z - a.z);
      if (d < bd && mushroomsAt(L.x, L.z)) {
        bd = d;
        best = { x: L.x, z: L.z, r: L.R };
      }
    }
    return best;
  }

  status(): Record<string, unknown> {
    return {
      near: this.near,
      bounces: this.bounce.bounces,
      bestBounce: Math.round(this.bounce.best),
      hops: this.hopN,
      clouds: this.spores.list.length,
      popped: this.spores.popped,
      slams: this.slams,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.terrain?.scatterIntercept?.(PUFF, null);
    this.spores.dispose();
  }
}

let sys: Mushrooms | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['B12'],
  slot: 'preVehicle',
  create: (ctx) => {
    gctx = ctx;
    return (sys = new Mushrooms(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function go(ctx: GameContext, x: number, z: number, agl: number, heading: number, extra: string, what: string): string {
  const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl)} heading ${Math.round(heading)}${extra}`);
  return r.startsWith('error') ? r : `${what} · ${r}`;
}

function capgarden(ctx: GameContext, args: string[]): string {
  const S = sys;
  if (!S) return 'error: mushrooms is off';
  const line = S.capLine();
  if (!line) return 'error: no line of big parasols found near the mushroom forest (biome go mushrooms first)';
  const [a, b] = line;
  const dx = b.ax - a.ax, dz = b.az - a.az;
  const d = len2(dx, dz) || 1;
  // above the first cap, a little before its centre, rolling toward the next one: drop, BOING, hop across
  const x = a.ax - (dx / d) * 30, z = a.az - (dz / d) * 30;
  const agl = a.height + (Number(args[0]) || 35);
  const spd = Math.round(Math.min(40, Math.max(14, d / 9)));
  return go(ctx, x, z, agl, headingOf(dx, dz), ` speed ${spd} exact`, `cap garden: ${Math.round(a.height)} m parasol, the next cap ${Math.round(d)} m ahead (drop on it: BOING ×1.12 per hop)`);
}

function mushroomsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: mushrooms is off';
  const sub = args[0] ?? 'status';
  if (sub === 'status') return JSON.stringify(S.status());
  if (sub === 'go') return ctx.commands.exec(`biome go mushrooms ${args.slice(1).join(' ')}`.trim());
  if (sub === 'hollow' || sub === 'sporehollow') {
    const h = S.sporeHollow();
    if (!h) return 'error: no spore hollow near the mushroom forest';
    return go(ctx, h.x - h.r - 90, h.z, 3, 90, '', 'Spore Hollow');
  }
  if (sub === 'clear') {
    S.spores.clear();
    return 'spore clouds cleared';
  }
  if (sub === 'slam') {
    const p = S.here();
    S.slam(p.x + 120, ctx.engine.camera.position.y, p.z, 260);
    return 'cap slam 120 m east of you';
  }
  return 'error: mushrooms [status] | go [agl N] [jet|car] | hollow | clear | slam';
}

registerAgentCommand('mushrooms', mushroomsCmd, 'mushrooms [status] · {bounces, bestBounce, clouds, popped, slams} · mushrooms go [agl N] [jet|car] · mushrooms hollow (Spore Hollow) · mushrooms slam (a cap-slam spore burst next to you) · mushrooms clear', { feature: NAME, aliases: ['mushroom'] });
registerAgentCommand('capgarden', (args, _raw, ctx) => capgarden(ctx, args), 'capgarden [drop m = 35] · your car above a big parasol cap rolling toward the next one: the caps are trampolines (×1.12 + 4 m/s per hop, ≤ 60 m/s); then turbo on; gas', { feature: NAME });
registerAgentCommand(
  'elder',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: mushrooms is off';
    const e = S.elder();
    if (!e) return 'error: no Elder Parasol near the mushroom forest (biome go mushrooms first)';
    const sub = args[0] ?? 'go';
    if (sub === 'fell') return ctx.commands.exec(`giant fell ${e.id} ${args[1] ?? ''}`.trim());
    if (sub === 'top' || sub === 'land') return go(ctx, e.ax, e.az, e.height + 40, 0, ' exact', `the Elder Parasol cap (${Math.round(e.height)} m)`);
    // 900 m out, level with the cap
    const x = e.ax - 900, z = e.az + 300;
    return go(ctx, x, z, Number(args[1]) || Math.round(e.height * 0.7), headingOf(e.ax - x, e.az - z), ' jet', `the Elder Parasol: ${Math.round(e.height)} m, id ${e.id} (elder fell = giant fell ${e.id})`);
  },
  'elder [go [agl]] · fly at the Elder Parasol (a 450 m mushroom, a 360 m bouncy cap) · elder top (drop onto its cap) · elder fell [n|e|s|w] (fell it: the cap slams down in a ring shockwave + spore burst)',
  { feature: NAME },
);
registerAgentCommand('puffs', () => sys?.puffs() ?? 'error: mushrooms is off', 'puffs · pops the nearest puffball within 400 m: the whole field goes up in a chain of spore clouds', { feature: NAME, aliases: ['puffballs'] });

registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w = words.join(' ');
  if (/\belder\b/.test(w)) {
    const e = S.elder();
    return e ? { x: e.ax, z: e.az, name: 'the Elder Parasol' } : null;
  }
  if (/\b(cap ?garden|caps?)\b/.test(w)) {
    const l = S.capLine();
    return l ? { x: l[0].ax, z: l[0].az, name: 'the cap garden' } : null;
  }
  return null;
});

registerAgentState(NAME, () => sys?.status() ?? { near: false });

// ─────────────────────────────── Teleport → places ───────────────────────────────

let placeCache: { x: number; z: number; t: number; list: PlaceDef[] } | null = null;
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const S = sys;
      if (!S || !ctx.origin) return [];
      const a = S.anchorNow();
      if (!a) return [];
      const now = performance.now();
      if (placeCache && placeCache.x === a.x && placeCache.z === a.z && now - placeCache.t < 20000) return placeCache.list;
      const out: PlaceDef[] = [];
      const line = S.capLine();
      if (line) {
        const [g, h] = line;
        const dx = h.ax - g.ax, dz = h.az - g.az, d = len2(dx, dz) || 1;
        out.push({ id: 'mushrooms.capgarden', name: 'Cap Garden', icon: '🍄', category: 'biome', feature: NAME, ax: g.ax - (dx / d) * 30, az: g.az - (dz / d) * 30, ring: 2, blurb: 'drop onto a 200 m cap and hop across (capgarden)', arrive: { agl: g.height + 35, speed: 18, heading: headingOf(dx, dz) } });
      }
      const e = S.elder();
      if (e) out.push({ id: 'mushrooms.elder', name: 'Elder Parasol', icon: '🍄', category: 'biome', feature: NAME, ax: e.ax - 900, az: e.az + 300, ring: 2, blurb: `${Math.round(e.height)} m, the biggest cap in the world (elder)`, arrive: { agl: Math.round(e.height * 0.7), heading: headingOf(900, -300) } });
      const s = S.sporeHollow();
      if (s) out.push({ id: 'mushrooms.hollow', name: 'Spore Hollow', icon: '🫧', category: 'biome', feature: NAME, ax: s.x - s.r - 90, az: s.z, ring: 2, blurb: 'glowing ponds, puffball fields (puffs)', arrive: { agl: 3, heading: 90 } });
      placeCache = { x: a.x, z: a.z, t: now, list: out };
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── God menu + Codex ───────────────────────────────

const run = (cmd: string) => () => {
  const ctx = gctx;
  if (!ctx) return;
  const r = ctx.commands.run(cmd);
  if (typeof r === 'string' && r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
};
registerGodItem({ id: 'mushrooms.capgarden', tab: 'world', section: 'Mushroom forest', label: 'Cap hopping (car above a cap)', icon: '🍄', feature: NAME, kind: 'button', onPress: run('capgarden'), command: 'capgarden' });
registerGodItem({ id: 'mushrooms.elder', tab: 'world', section: 'Mushroom forest', label: 'Fly at the Elder Parasol', icon: '🛩️', feature: NAME, kind: 'button', onPress: run('elder'), command: 'elder' });
registerGodItem({ id: 'mushrooms.elderfell', tab: 'world', section: 'Mushroom forest', label: 'Fell the Elder Parasol (cap slam)', icon: '🪓', feature: NAME, kind: 'button', onPress: run('elder fell'), command: 'elder fell' });
registerGodItem({ id: 'mushrooms.puffs', tab: 'world', section: 'Mushroom forest', label: 'Pop the nearest puffball field', icon: '🫧', feature: NAME, kind: 'button', onPress: run('puffs'), command: 'puffs' });

registerCodex({
  id: 'B12',
  title: 'Giant mushroom forest',
  pitch: '400 m mushrooms with trampoline caps: bounce cars and planes across the canopy.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Mushroom forest, or Places → Cap Garden / Elder Parasol / Spore Hollow. Tab → World → Mushroom forest.',
    pad: 'GOD → Teleport → Places → Cap Garden. GOD → World → Mushroom forest.',
    phone: '☰ GOD → Teleport → Places → Cap Garden. ☰ GOD → World → Mushroom forest.',
  },
  tryIt: 'day; capgarden; wait 2; turbo on; gas',
});

