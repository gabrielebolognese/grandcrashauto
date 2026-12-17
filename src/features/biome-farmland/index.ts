/**
 * B02 · Farmland & villages (ring 0): the live module of the farmland biome (src/terrain/biomes/defs/b02-farmland.ts).
 *  - Silos (1–3 per farmstead, 18–32 m): the scatter hands a breaking silo over (`terrain.scatterIntercept`): the
 *    grain dust fireballs out of the top, the roof flies, the body splits into its three sections, and two secondary
 *    pops (D01) bring down the next silo in the row and flatten the barn (collapse.ts).
 *  - Old windmills on the rises: they burst, throw their cap and cartwheel their sails away (collapse.ts).
 *  - Rolling hay bales: blasted / rammed bales become rolling wheels (≤ 12 bodies), burning after a blast, rolling down
 *    the slope into the barn (bales.ts).
 *  - Balloon mornings: 6–12 hot-air balloons on clear farmland mornings 05:30–08:30 (balloons.ts; TODO(Y14)).
 * Commands: farmland, balloons, silos, bales · targets `silo` / `windmill` for `fly … target` · Codex B02.
 */
import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { ICommands } from '../../game/commands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { RollingBales } from './bales';
import { Balloons } from './balloons';
import { FarmCollapses } from './collapse';
import { CFG } from './config';
import { len2 } from '../../core/math';

const NAME = 'farmland';
const SILO = 'farmland.silo';
const WINDMILL = 'farmland.windmill';

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();

class Farmland implements FeatureSystem {
  readonly name = NAME;
  readonly mat: THREE.MeshStandardMaterial;
  readonly collapses: FarmCollapses;
  readonly bales: RollingBales;
  readonly balloons: Balloons;
  private offs: (() => void)[] = [];
  private built = false;
  private wrapped = false;

  constructor(private ctx: GameContext) {
    // one program for the bales, balloon envelopes and baskets (vertex colours × instance colour)
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, flatShading: true });
    this.mat.name = 'farmland.props';
    this.collapses = new FarmCollapses(ctx);
    this.bales = new RollingBales(ctx, this.mat);
    this.balloons = new Balloons(ctx, this.mat);
  }

  init(): void {
    const ctx = this.ctx;
    this.bales.build();
    this.balloons.build();
    this.built = true;
    const T = ctx.terrain;
    T?.scatterIntercept?.(SILO, (b) => this.collapses.take(b, 0));
    T?.scatterIntercept?.(WINDMILL, (b) => this.collapses.take(b, 1));
    T?.scatterIntercept?.('hay', (b) => this.bales.take(b));
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.collapses.originShift(delta.x, delta.z);
        this.bales.originShift(delta.x, delta.z);
        this.balloons.originShift(delta.x, delta.z);
      }),
      ev.on('damage.hit', ({ input }) => this.balloons.onHit(input.position, input.radius, input.kind)),
      ev.on('damage.restored', (e) => {
        if (e.near) return; // a partial restore (one chain site) is not ours
        this.bales.clear();
        this.collapses.clear();
      }),
    );
  }

  warmup(): void {
    // the shared material appears later (first bale / balloon): compile it now, instanced with colours + shadows
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color', shadow: true }]);
  }

  postStep(): void {
    if (this.built) this.bales.postStep();
  }

  update(dt: number, alpha: number): void {
    if (!this.built) return;
    if (!this.wrapped) this.wrap();
    this.collapses.update(dt);
    this.bales.update(dt, alpha);
    const focus = this.ctx.game.state === 'driving' ? this.ctx.control?.active?.focus ?? null : null;
    this.balloons.update(dt, this.ctx.engine.realDt, focus);
  }

  /** `fly … target silo` / `target windmill`: the nearest standing one (loaded scatter). TODO(Z00): an aim registry. */
  private wrap(): void {
    const ctx = this.ctx;
    const cmds = ctx.commands as (ICommands & { __b02?: boolean }) | undefined;
    if (!cmds || typeof cmds.findTarget !== 'function') {
      this.wrapped = true;
      return;
    }
    if (!cmds.__b02) {
      const orig = cmds.findTarget.bind(cmds);
      cmds.findTarget = (words: readonly string[]) => {
        const w0 = (words[0] ?? '').toLowerCase();
        const model = w0 === 'silo' || w0 === 'silos' ? SILO : w0 === 'windmill' || w0 === 'windmills' || w0 === 'mill' ? WINDMILL : '';
        if (model) {
          const n = nearest(ctx, model, 6000);
          if (n) {
            const off = ctx.origin.offset;
            return { x: n.x + off.x, z: n.z + off.z, name: model === SILO ? 'the nearest silo' : 'the nearest windmill' };
          }
        }
        return orig(words);
      };
      cmds.__b02 = true;
    }
    this.wrapped = true;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    const T = this.ctx.terrain;
    T?.scatterIntercept?.(SILO, null);
    T?.scatterIntercept?.(WINDMILL, null);
    T?.scatterIntercept?.('hay', null);
    this.bales.dispose();
    this.balloons.dispose();
    this.collapses.clear();
    this.mat.dispose();
    this.built = false;
  }
}

let sys: Farmland | null = null;
registerFeature({ name: NAME, ids: ['B02'], slot: 'postVehicle', create: (ctx) => (sys = new Farmland(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const NEAR: number[] = [];
/** Where the player is (LOCAL): the controllable while playing, else the camera. */
function here(ctx: GameContext): THREE.Vector3 {
  const f = ctx.control?.active?.focus;
  return f ? _f.copy(f) : _f.copy(ctx.engine.camera.position);
}
/** The nearest standing instance of a model (LOCAL base + yaw + scale), loaded scatter only. */
function nearest(ctx: GameContext, model: string, radius: number): { x: number; y: number; z: number; yaw: number; s: number; d: number } | null {
  const p = here(ctx);
  const n = ctx.terrain?.scatterNear?.(model, p, radius, NEAR, 400) ?? 0;
  let best = -1;
  let bd = Infinity;
  for (let i = 0; i < n; i++) {
    const dx = NEAR[i * 5] - p.x;
    const dz = NEAR[i * 5 + 2] - p.z;
    const d = dx * dx + dz * dz;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  if (best < 0) return null;
  return { x: NEAR[best * 5], y: NEAR[best * 5 + 1], z: NEAR[best * 5 + 2], yaw: NEAR[best * 5 + 3], s: NEAR[best * 5 + 4], d: Math.sqrt(bd) };
}

/** Silo rows near the player: silos within 14 m of each other form a row (one farm). LOCAL centres. */
function siloRows(ctx: GameContext, radius: number): { x: number; z: number; y: number; n: number; d: number; first: number }[] {
  const p = here(ctx);
  const n = ctx.terrain?.scatterNear?.(SILO, p, radius, NEAR, 400) ?? 0;
  const row = new Int32Array(n).fill(-1);
  const rows: { x: number; z: number; y: number; n: number; d: number; first: number }[] = [];
  for (let i = 0; i < n; i++) {
    if (row[i] >= 0) continue;
    const r = rows.length;
    row[i] = r;
    const stack = [i];
    let sx = 0, sz = 0, sy = 0, c = 0;
    while (stack.length) {
      const k = stack.pop()!;
      sx += NEAR[k * 5];
      sy += NEAR[k * 5 + 1];
      sz += NEAR[k * 5 + 2];
      c++;
      for (let j = 0; j < n; j++) {
        if (row[j] >= 0) continue;
        const dx = NEAR[j * 5] - NEAR[k * 5];
        const dz = NEAR[j * 5 + 2] - NEAR[k * 5 + 2];
        if (dx * dx + dz * dz < 14 * 14) {
          row[j] = r;
          stack.push(j);
        }
      }
    }
    const x = sx / c, z = sz / c;
    rows.push({ x, z, y: sy / c, n: c, d: len2(x - p.x, z - p.z), first: i });
  }
  rows.sort((a, b) => a.d - b.d);
  return rows;
}

const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

// ─────────────────────────────── commands ───────────────────────────────

registerAgentCommand(
  'balloons',
  (args, _raw, ctx) => {
    const sub = args[0] ?? '';
    // T7 hook (Y14): the fiesta words go to the sky-show fiestas (`fiesta …`): balloons ascend | glow | here | fiesta | log, balloon fire nearest
    if (/^(ascend|launch|glow|night|here|me|at|fiesta|site|sunrise|fire|ignite|burn|tear|log|status|giant|special|count|neon|violet)$/.test(sub.toLowerCase()) && ctx.commands.has('fiesta')) return ctx.commands.exec(`fiesta ${args.join(' ')}`);
    const B = sys?.balloons;
    if (!B) return 'error: the farmland module is not running';
    if (sub === 'pop') {
      const n = B.popAll();
      return n ? `🎈 popped ${n} balloon${n > 1 ? 's' : ''}: burning envelopes and tumbling baskets coming down` : 'error: no balloons in the sky (balloons spawns them)';
    }
    if (sub === 'clear' || sub === 'off') {
      B.clear();
      return '🎈 balloons cleared';
    }
    const want = sub && Number.isFinite(parseInt(sub, 10)) ? Math.max(1, Math.min(12, parseInt(sub, 10))) : B.countForQuality();
    const n = B.spawn(want, true);
    if (!n) return `error: all ${B.live} balloons are already up (balloons pop / balloons clear)`;
    const C = CFG.balloons;
    return `🎈 ${n} hot-air balloons drifting with the wind ${C.alt[0]}–${C.alt[1]} m up, ${km(C.ring[0])}–${km(C.ring[1])} in front of you · fly through one or shoot it: it pops, the basket drops, explosions set the envelope alight`;
  },
  'balloons [n | pop | clear] · balloon morning NOW: 6–12 hot-air balloons (quality) drift with the wind 150–600 m up in front of you (they also come by themselves on clear farmland mornings 05:30–08:30) · fly through one, shoot it or blast it: it pops, the envelope collapses (burning after a blast) and the basket tumbles into the fields · balloons pop pops them all',
  { feature: NAME, aliases: ['balloon'] },
);

registerAgentCommand(
  'silos',
  (args, _raw, ctx) => {
    const sub = args[0] ?? '';
    const rows = siloRows(ctx, 3000);
    if (!rows.length) return 'error: no standing silos loaded within 3 km (they stand beside the farmland barns, 1–3 per farm): biome go farmland first';
    const off = ctx.origin.offset;
    if (sub === 'go' || sub === 'view' || sub === 'tp') {
      const k = Math.max(0, Math.min(rows.length - 1, (parseInt(args[1] ?? '1', 10) || 1) - 1));
      const r = rows[k];
      const p = here(ctx);
      let dx = p.x - r.x;
      let dz = p.z - r.z;
      const l = len2(dx, dz) || 1;
      dx /= l;
      dz /= l;
      const vx = r.x + dx * 75 + off.x;
      const vz = r.z + dz * 75 + off.z;
      const heading = Math.round(((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360);
      const res = ctx.commands.exec(`teleport at ${Math.round(vx)} ${Math.round(vz)} agl 25 heading ${heading}`);
      if (res.startsWith('error')) return res;
      return `🏭 facing a row of ${r.n} silo${r.n > 1 ? 's' : ''} from 75 m, 25 m up (silos blast sets it off)`;
    }
    if (sub === 'blast' || sub === 'bomb' || sub === 'ignite') {
      const n = nearest(ctx, SILO, 3000);
      if (!n) return 'error: no standing silo within 3 km';
      _v.set(n.x, n.y + 6 * n.s, n.z);
      if (ctx.fx.blast) ctx.fx.blast({ position: _v.clone(), tier: 'medium', radius: 9, source: 'farmland.silos' });
      else ctx.damage?.apply({ position: _v, radius: 9, impulse: 16, kind: 'explosion', source: 'farmland.silos' });
      return `💥 the silo ${km(n.d)} ${compass(n.x - here(ctx).x, n.z - here(ctx).z)} of you goes up: grain-dust fireball, the roof flies, the next one in the row follows`;
    }
    const lines = rows.slice(0, 6).map((r, i) => {
      const p = here(ctx);
      return `  ${i + 1}. ${r.n} silo${r.n > 1 ? 's' : ''} · ${km(r.d)} ${compass(r.x - p.x, r.z - p.z)} · at ${Math.round(r.x + off.x)} ${Math.round(r.z + off.z)}`;
    });
    return `🏭 ${rows.length} silo row${rows.length > 1 ? 's' : ''} within 3 km (nearest first):\n${lines.join('\n')}\n(silos go [n] · silos blast · fly viper target silo in 8)`;
  },
  'silos [go [n] | blast] · the nearest silo rows (1–3 silos beside each farmland barn) with distance, bearing and absolute x z · silos go [n] = a view of row n from 75 m · silos blast = blow up the nearest silo (grain-dust fireball, roof flung, the body splits in three, the next silo in the row follows within 2 s) · fly <jet> target silo aims at the nearest one',
  { feature: NAME, aliases: ['silo'] },
);

registerAgentCommand(
  'bales',
  (args, _raw, ctx) => {
    const B = sys?.bales;
    if (!B) return 'error: the farmland module is not running';
    const want = Math.max(1, Math.min(12, parseInt(args[0] ?? '6', 10) || 6));
    const p = here(ctx);
    // drop them uphill of the player when there is a slope, else around in a ring, all burning
    let made = 0;
    for (let i = 0; i < want; i++) {
      const a = (i / want) * Math.PI * 2 + Math.random() * 0.4;
      const d = 18 + Math.random() * 22;
      const x = p.x + Math.cos(a) * d;
      const z = p.z + Math.sin(a) * d;
      let y = 0;
      try {
        y = ctx.world.groundHeightAt(x, z);
      } catch {
        y = p.y;
      }
      if (!Number.isFinite(y)) y = p.y;
      if (B.queue(x, y + 0.5, z, -Math.cos(a), -Math.sin(a), true, 6)) made++;
    }
    return made ? `🔥 ${made} burning hay bale${made > 1 ? 's' : ''} rolling (downhill where it slopes): they set trees and barns alight on the way` : 'error: all 12 bales are already rolling';
  },
  'bales [n] · n burning round hay bales (max 12 at once) dropped 20–40 m around you, rolling downhill (or toward you on flat ground), setting what they roll through alight · blasting or ramming any hay bale in the world does the same',
  { feature: NAME, aliases: ['bale'] },
);

registerAgentCommand(
  'farmland',
  (_args, _raw, ctx) => {
    const w = ctx.terrain?.biomeWeightNear?.('farmland', 3000) ?? 0;
    const s = sys;
    const fuel = ctx.terrain?.fieldFuel?.(here(ctx).x, here(ctx).z) ?? -1;
    return [
      `🌾 farmland weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go farmland)'} · field fuel here ${fuel < 0 ? 'not a field' : fuel.toFixed(2)}`,
      `silos collapsed ${s?.collapses.stats.silos ?? 0} · windmills ${s?.collapses.stats.windmills ?? 0} · bales rolling ${s?.bales.stats.live ?? 0} (released ${s?.bales.stats.released ?? 0}) · balloons up ${s?.balloons.live ?? 0} (popped ${s?.balloons.stats.popped ?? 0})`,
      'commands: balloons · silos [go|blast] · bales [n] · fly viper target silo | windmill',
    ].join('\n');
  },
  'farmland · the B02 status: farmland weight around you, the field fuel under you (D05 data), silos / windmills collapsed, bales rolling, balloons up, and the farm commands',
  { feature: NAME },
);

registerAgentState(NAME, () => ({
  silos: sys?.collapses.stats.silos ?? 0,
  windmills: sys?.collapses.stats.windmills ?? 0,
  collapsing: sys?.collapses.active ?? 0,
  bales: sys?.bales.stats.live ?? 0,
  balesBurning: sys?.bales.stats.burning ?? 0,
  balloons: sys?.balloons.live ?? 0,
  balloonsPopped: sys?.balloons.stats.popped ?? 0,
}));

registerCodex({
  id: 'B02',
  title: 'Farmland & villages',
  pitch: 'Golden fields, silos and windmills: the calmest place to start a fire.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Farmland. Bomb a silo (the row follows), blast the hay bales (they roll down the hill on fire), fly a jet through the morning balloons.',
    pad: 'No new buttons: GOD → Teleport → Biomes → Farmland.',
    phone: 'No new buttons: ☰ GOD → Teleport → Biomes → Farmland.',
  },
  tryIt: 'time 07:00; biome go farmland agl 200; balloons',
});
