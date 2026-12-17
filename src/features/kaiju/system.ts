import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry } from '../../game/registry';
import { BossBar } from '../ufo/BossBar';
import { breathMaterials, disposeBreathAssets } from './Breath';
import { KAIJU } from './config';
import { Kaiju, type KaijuAction, type KaijuAssets } from './Kaiju';
import { buildKaiju, disposeKaijuMaterial, kaijuMaterial } from './KaijuMesh';
import { KaijuSound } from './sound';

const DIRS: Record<string, [number, number]> = {
  n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [0.7071, -0.7071], nw: [-0.7071, -0.7071], se: [0.7071, 0.7071], sw: [-0.7071, 0.7071],
  north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0],
};
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const _v = new THREE.Vector3();
const _h = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

/** Y05 · owner of the (one) kaiju: assets, spawn search, the `kaiju` command, the boss bar, state. */
export class KaijuSystem implements FeatureSystem {
  readonly name = 'kaiju';
  k: Kaiju | null = null;
  private as: KaijuAssets | null = null;
  private lo: THREE.BufferGeometry | null = null;
  private sound: KaijuSound | null = null;
  private readonly bar = new BossBar();
  private offs: (() => void)[] = [];
  spawns = 0;
  tris = { hi: 0, lo: 0 };

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    try {
      const mat = kaijuMaterial();
      const lo = buildKaiju(1);
      this.lo = lo.geo;
      this.tris.lo = Math.round(lo.tris);
      this.sound = new KaijuSound(ctx);
      const bm = breathMaterials();
      warmMaterials(ctx, [
        { material: mat, skinned: true, shadow: true, geometry: lo.geo },
        { material: bm.outer },
        { material: bm.core },
        { material: bm.glow },
      ]);
    } catch (err) {
      reportError('[kaiju] init failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', (e) => this.k?.shift(e.delta.x, e.delta.z)),
      ctx.events.on('physicsBudget.cleanup', () => {
        if (this.k && this.k.state === 'down') this.dismiss();
      }),
      ctx.events.on('damage.restored', (e) => {
        if (!e.near && this.k && this.k.state === 'down') this.dismiss();
      }),
    );
  }

  private assets(): KaijuAssets | null {
    if (this.as) return this.as;
    if (!this.lo || !this.sound) return null;
    const hi = buildKaiju(0);
    this.tris.hi = Math.round(hi.tris);
    this.as = { hi: hi.geo, lo: this.lo, mat: kaijuMaterial(), sound: this.sound };
    return this.as;
  }

  fixedUpdate(dt: number): void {
    const k = this.k;
    if (!k) return;
    try {
      k.step(dt);
    } catch (err) {
      reportError('[kaiju] step failed', err);
      this.dismiss();
    }
  }

  update(dt: number): void {
    const k = this.k;
    if (!k) return;
    try {
      k.frame(dt, this.ctx.engine.camera.position);
    } catch (err) {
      reportError('[kaiju] frame failed', err);
      this.dismiss();
    }
  }

  uiUpdate(): void {
    const k = this.k;
    if (!k || k.state === 'down' || k.state === 'fall') {
      this.bar.hide();
      return;
    }
    const horns = (k.hornAlive[0] ? 1 : 0) + (k.hornAlive[1] ? 1 : 0);
    const label = k.state === 'rise' ? 'BRINEHORN · RISING' : `BRINEHORN${k.enraged ? ' · ENRAGED' : ''}${horns < 2 ? ` · HORNS ${horns}/2` : ''}`;
    this.bar.show(label, k.hpFrac, k.enraged ? '#ff6b5a' : '#3ff5d8');
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  /**
   * The nearest water ≥ minDepth (LOCAL) on a `grid` m lattice around a LOCAL point, ring by ring out to `range`.
   * Prefers wading depth (≤ 110 m) in each ring; seaOnly = the ocean only.
   */
  findWater(cx: number, cz: number, range: number, seaOnly: boolean): { x: number; z: number; depth: number } | null {
    const T = this.ctx.terrain;
    const S = KAIJU.scan;
    const g = S.grid;
    const R = Math.ceil(range / g);
    let deep: { x: number; z: number; depth: number } | null = null;
    for (let r = 0; r <= R; r++) {
      let best: { x: number; z: number; depth: number } | null = null;
      let bd = Infinity;
      for (let i = -r; i <= r; i++) {
        for (let j = -r; j <= r; j++) {
          if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
          const x = cx + i * g, z = cz + j * g;
          let depth = 0;
          let sea = false;
          const wi = T.waterInfo?.(x, z);
          if (wi) {
            depth = wi.depth;
            sea = wi.kind === 'sea';
          } else {
            const wy = T.waterAt(x, z);
            if (wy !== null) depth = wy - this.ctx.world.groundHeightAt(x, z);
            sea = true;
          }
          if (!(depth >= S.minDepth) || (seaOnly && !sea)) continue;
          const d2 = (x - cx) ** 2 + (z - cz) ** 2;
          if (depth <= 110) {
            if (d2 < bd) {
              bd = d2;
              best = { x, z, depth };
            }
          } else if (!deep) deep = { x, z, depth };
        }
      }
      if (best) return best;
      if (deep && r > R / 2) return deep;
    }
    return deep;
  }

  /** Spawn at LOCAL (x, z) heading toward the goal; replaces the previous one. */
  spawnAt(x: number, z: number, fromWater: boolean, goal: { mode: 'me' | 'point'; x: number; z: number; name: string }, where: string): string {
    const as = this.assets();
    if (!as) return 'error: kaiju assets failed (see the debug overlay)';
    this.k?.dispose();
    this.k = null;
    const yaw = Math.atan2(goal.x - x, goal.z - z);
    const k = new Kaiju(this.ctx, as, x, z, yaw, fromWater);
    k.setGoal(goal.mode, goal.x, goal.z, goal.name);
    this.k = k;
    this.spawns++;
    k.frame(0, this.ctx.engine.camera.position);
    this.ctx.events.emit('kaiju', { state: 'rise', position: k.center });
    this.ctx.events.emit('toast', { text: fromWater ? '🌊 The water is boiling…' : '🌋 The ground is splitting…', ms: 2600 });
    try {
      this.ctx.audio.cineSirens?.onChaosEvent(_v.set(x, 0, z), 4);
    } catch {
      /* sirens optional */
    }
    const d = len2(goal.x - x, goal.z - z);
    return `kaiju: Brinehorn rises ${fromWater ? 'from the water' : 'out of the ground'} ${where} (${km(d)} from ${goal.name}) and walks toward ${goal.name}`;
  }

  dismiss(): string {
    if (!this.k) return 'kaiju: none';
    this.k.dispose();
    this.k = null;
    this.bar.hide();
    this.ctx.events.emit('kaiju', { state: 'off', position: _v.set(0, 0, 0) });
    return 'kaiju: dismissed';
  }

  /** Nearest city to the player (LOCAL): the start city or any 'city' place. */
  nearestCity(): { x: number; z: number; name: string } | null {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const p = ctx.control.handoff(_h).position;
    const px = p.x + o.x, pz = p.z + o.z;
    let best: { x: number; z: number; name: string } | null = ctx.commands.findTarget(['downtown']);
    let bd = best ? (best.x - px) ** 2 + (best.z - pz) ** 2 : Infinity;
    for (const pl of registry.placesCached(ctx)) { // T1 hook (Z09-g): no cold provider sweep
      if (pl.category !== 'city' || !Number.isFinite(pl.ax) || !Number.isFinite(pl.az)) continue;
      const d = (pl.ax - px) ** 2 + (pl.az - pz) ** 2;
      if (d < bd) {
        bd = d;
        best = { x: pl.ax, z: pl.az, name: pl.name };
      }
    }
    return best ? { x: best.x - o.x, z: best.z - o.z, name: best.name } : null;
  }

  /** Resolve a goal phrase (LOCAL). */
  private goalOf(words: string[]): { mode: 'me' | 'point'; x: number; z: number; name: string } | null {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const q = words.join(' ');
    const p = ctx.control.handoff(_h).position;
    if (q === 'me' || q === 'you' || q === 'player') return { mode: 'me', x: p.x, z: p.z, name: 'you' };
    if (!q || q === 'city' || q === 'the city' || q === 'nearest city' || q === 'town') {
      const c = this.nearestCity();
      return c ? { mode: 'point', x: c.x, z: c.z, name: c.name } : { mode: 'me', x: p.x, z: p.z, name: 'you' };
    }
    const t = ctx.commands.findTarget(words);
    if (!t) return null;
    return { mode: 'point', x: t.x - o.x, z: t.z - o.z, name: t.name };
  }

  /** `kaiju [from <dir|sea|lake|here>] [to <where>]` → spawn. */
  spawnCmd(words: string[]): string {
    const ctx = this.ctx;
    let from = '';
    let to: string[] = [];
    let at: string[] | null = null;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w === 'from' && i + 1 < words.length) {
        from = words[++i];
        if (from === 'the' && i + 1 < words.length) from = words[++i];
      } else if (w === 'to' || w === 'toward' || w === 'towards') {
        to = words.slice(i + 1);
        break;
      } else if (w === 'here') from = 'here';
      else if (w === 'at' || w === 'in') {
        at = words.slice(i + 1);
        break;
      } else if (w === 'sea' || w === 'lake') from = w;
      else if (DIRS[w]) from = w;
    }
    const goal = this.goalOf(to.length ? to : from === 'here' ? ['me'] : []);
    if (!goal) return 'error: kaiju [from n|e|s|w|sea|lake|here] [to me|city|<place>] · kaiju at <place>';
    const p = ctx.control.handoff(_h).position;
    // rise at a named point
    if (at) {
      const t = ctx.commands.findTarget(at);
      if (!t) return 'error: kaiju at <place | X Z>';
      const o = ctx.origin.offset;
      const x = t.x - o.x, z = t.z - o.z;
      const w = this.findWater(x, z, 600, false);
      const g = to.length ? goal : { mode: 'me' as const, x: p.x, z: p.z, name: 'you' };
      return w ? this.spawnAt(w.x, w.z, true, g, `at ${t.name}`) : this.spawnAt(x, z, false, g, `at ${t.name}`);
    }
    if (from === 'here') {
      // 220 m in front of you (it must not rise on top of you)
      const yaw = _h.yaw;
      const x = p.x + Math.sin(yaw) * 220, z = p.z + Math.cos(yaw) * 220;
      const w = this.findWater(x, z, 400, false);
      return w ? this.spawnAt(w.x, w.z, true, goal, 'right here') : this.spawnAt(x, z, false, goal, 'right here');
    }
    const S = KAIJU.scan;
    if (DIRS[from]) {
      const [dx, dz] = DIRS[from];
      const bx = goal.x + dx * 750, bz = goal.z + dz * 750;
      const w = this.findWater(bx, bz, 800, false);
      return w ? this.spawnAt(w.x, w.z, true, goal, `in the ${from}`) : this.spawnAt(bx, bz, false, goal, `in the ${from}`);
    }
    if (from === 'sea') {
      const w = this.findWater(goal.x, goal.z, S.seaRange, true) ?? this.findWater(goal.x, goal.z, S.range, false);
      if (w) return this.spawnAt(w.x, w.z, true, goal, 'from the sea');
    } else {
      const w = this.findWater(goal.x, goal.z, S.range, from === 'sea') ?? (from === 'lake' ? null : this.findWater(goal.x, goal.z, S.seaRange, true));
      if (w) return this.spawnAt(w.x, w.z, true, goal, from === 'lake' ? 'from the lake' : 'from the nearest deep water');
    }
    // no water: out of the ground 700 m from the goal, on the far side from you
    let dx = goal.x - p.x, dz = goal.z - p.z;
    const l = len2(dx, dz);
    if (l > 1) {
      dx /= l;
      dz /= l;
    } else {
      dx = Math.sin(_h.yaw);
      dz = Math.cos(_h.yaw);
    }
    return this.spawnAt(goal.x + dx * 700, goal.z + dz * 700, false, goal, '(no deep water near: out of the ground)');
  }

  // ─────────────────────────────── command ───────────────────────────────
  command(args: string[]): string {
    const ctx = this.ctx;
    const w = args.filter((x) => x !== 'the' && x !== 'a');
    const verb = w[0] ?? '';
    const k = this.k;
    const live = () => (k && k.alive ? null : 'error: no kaiju standing (kaiju from sea to city)');
    switch (verb) {
      case 'off':
      case 'dismiss':
      case 'clear':
      case 'remove':
        return this.dismiss();
      case 'status':
      case 'state':
      case 'info':
        return this.describe();
      case 'down':
      case 'kill':
      case 'defeat':
      case 'topple': {
        const e = live();
        if (e) return e;
        k!.down();
        return 'kaiju: Brinehorn staggers for 4 s, then falls onto the tallest tower near its heading (8 s)';
      }
      case 'hurt':
      case 'damage': {
        const e = live();
        if (e) return e;
        const pct = parseFloat((w[1] ?? '10').replace('%', ''));
        if (!Number.isFinite(pct)) return 'error: kaiju hurt <percent>';
        k!.hurtPercent(pct);
        return `kaiju: -${pct}% → ${Math.round(k!.hpFrac * 100)}% (${Math.round(k!.hp)} HP)${k!.enraged ? ', enraged' : ''}`;
      }
      case 'walk':
      case 'go':
      case 'goto': {
        const e = live();
        if (e) return e;
        const rest = w.slice(1).filter((x) => x !== 'to');
        const g = this.goalOf(rest);
        if (!g) return 'error: kaiju walk to <me | city | place>';
        k!.setGoal(g.mode, g.x, g.z, g.name);
        return `kaiju: walking to ${g.name}`;
      }
      case 'roar':
      case 'stomp':
      case 'tail':
        return this.act(verb, null, false, '');
      case 'sweep':
        return this.act('tail', null, false, '');
      case 'breath':
      case 'breathe':
      case 'beam': {
        const e = live();
        if (e) return e;
        const rest = w.slice(1).filter((x) => x !== 'at' && x !== 'on');
        const q = rest.join(' ');
        if (q === 'me' || q === 'you') return this.act('breath', null, true, 'you');
        if (!q || q === 'nearest tower' || q === 'tower' || q === 'nearest building' || q === 'building' || q === 'auto') {
          const t = k!.tallestNear(k!.px, k!.pz, KAIJU.attacks.breath.range, true) ?? k!.tallestNear(k!.px, k!.pz, 2500, true);
          if (!t) return this.act('breath', null, true, 'you');
          return this.act('breath', t.p, false, t.name);
        }
        const t = ctx.commands.findTarget(rest);
        if (!t) return 'error: kaiju breath <nearest tower | me | place | X Z>';
        const o = ctx.origin.offset;
        const ay = ctx.commands.aimAt(t.x, t.z);
        const gy = ctx.world.groundHeightAt(t.x - o.x, t.z - o.z);
        _v.set(t.x - o.x, ay !== null ? ay * 0.6 + gy * 0.4 : gy + 2, t.z - o.z);
        return this.act('breath', _v, false, t.name);
      }
      case 'grab':
      case 'throw': {
        const e = live();
        if (e) return e;
        const q = w.slice(1).join(' ');
        if (q === 'me' || q === 'you') return this.act('grab', null, true, 'you');
        if (q.includes('plane') || q.includes('jet')) {
          if (ctx.game.mode === 'plane') return this.act('grab', null, true, 'your plane');
          return 'error: kaiju grab nearest plane: only your own plane can be grabbed (fly close to it)';
        }
        return this.act('grab', null, false, '');
      }
      case 'swat':
        return this.act('swat', null, true, 'you');
      case 'help':
        return DOC_SHORT;
      default:
        return this.spawnCmd(verb === 'spawn' ? w.slice(1) : w);
    }
  }

  private act(a: string, target: THREE.Vector3 | null, me: boolean, name: string): string {
    const k = this.k;
    if (!k || !k.alive) return 'error: no kaiju standing (kaiju from sea to city)';
    return k.forceAction(a as KaijuAction, target, me, name);
  }

  describe(): string {
    const k = this.k;
    if (!k) return 'kaiju: none (kaiju from sea to city)';
    const o = this.ctx.origin.offset;
    return `kaiju: ${k.state}${k.action !== 'none' ? ` (${k.action}${k.actName ? ` → ${k.actName}` : ''})` : ''} at ${Math.round(k.px + o.x)} ${Math.round(k.pz + o.z)} · ${Math.round(k.hp)}/${k.hpMax} HP${k.enraged ? ' · ENRAGED' : ''} · horns ${(k.hornAlive[0] ? 1 : 0) + (k.hornAlive[1] ? 1 : 0)}/2 · goal ${k.goalName || 'none'} · ${km(k.dist)} from the camera`;
  }

  state(): unknown {
    const k = this.k;
    if (!k) return { state: 'off' };
    const o = this.ctx.origin.offset;
    return {
      state: k.state,
      x: Math.round(k.px + o.x),
      z: Math.round(k.pz + o.z),
      hp: Math.round(k.hp),
      hpMax: k.hpMax,
      target: k.goalName || null,
      action: k.action === 'none' ? null : k.action,
      actionTarget: k.actName || null,
      enraged: k.enraged,
      horns: (k.hornAlive[0] ? 1 : 0) + (k.hornAlive[1] ? 1 : 0),
      fallOnto: k.state === 'fall' || k.state === 'down' ? k.fallName : null,
      distance: Math.round(k.dist),
      tris: this.tris,
    };
  }

  /** LOCAL aim point (the chest core) of a standing kaiju. */
  aim(out: THREE.Vector3): THREE.Vector3 | null {
    const k = this.k;
    if (!k || !k.alive) return null;
    return k.aimPoint(out);
  }

  dispose(): void {
    this.k?.dispose();
    this.k = null;
    this.bar.dispose();
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.as?.hi.dispose();
    this.lo?.dispose();
    this.as = null;
    this.lo = null;
    disposeBreathAssets();
    disposeKaijuMaterial();
  }
}

export const DOC_SHORT =
  'kaiju [from n|e|s|w|sea|lake|here] [to me|city|<place>] · kaiju at <place> · kaiju roar|stomp|tail · kaiju breath <nearest tower|me|place> · ' +
  'kaiju grab <nearest car|me> · kaiju walk to <where> · kaiju hurt <percent> · kaiju down · kaiju status · kaiju off';
