/**
 * Z09 · Arrival boom + streaming commands (owner T1). Every ground teleport ends with a sonic-boom arrival: the warp's
 * white flash (G02's WarpCover), a light flash on the ground, a small shock ring + dust, a camera thump, and a 25 m
 * knock-over (D01 'impact' through ctx.damage + a radial push of props / people / parked cars) that spares the player
 * at its centre. The streaming itself is core: `ctx.streaming` (src/core/Streaming.ts). Video maker: `streaming`.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registry } from '../../game/registry';
import type { DestructibleHandle } from '../damage/types';

const NAME = 'arrival';
const UP = new THREE.Vector3(0, 1, 0);

class ArrivalBoom implements FeatureSystem {
  readonly name = NAME;
  private offs: (() => void)[] = [];
  private p = new THREE.Vector3();
  private player: unknown = null;
  /** D01 skip: the player's own vehicle is never hit (allocation-free, no shared mutable state beyond the ref). */
  private readonly skip = (h: DestructibleHandle): boolean => !!this.player && h.spec.pushBody === this.player;
  booms = 0;
  last: { x: number; z: number; pushed: number; reached: number } | null = null;

  constructor(private ctx: GameContext) {}

  init(): void {
    this.offs.push(
      this.ctx.events.on('teleport.arrived', (e) => {
        // ☄ arrivals already blew a 40 m crater; air arrivals have nothing under them to knock over
        if (e.alt !== 'ground' || e.kind === 'plane') return;
        this.boom(e.position);
      }),
    );
  }

  boom(at: THREE.Vector3): void {
    const { ctx } = this;
    const S = CONFIG.streaming;
    const p = this.p;
    let g = at.y;
    try {
      const h = ctx.world.groundHeightAt(at.x, at.z);
      if (Number.isFinite(h) && Math.abs(h - at.y) < 6) g = h;
      if (ctx.world.isDeepWater(at.x, at.z)) return; // a splash arrival: the sea takes it
    } catch {
      /* world */
    }
    p.set(at.x, g + 0.6, at.z);
    this.booms++;
    let pushed = 0;
    let reached = 0;
    try {
      ctx.fx.flash?.(p.x, p.y + 4, p.z, 9, 6, 60);
      ctx.fx.dust(p, 1.4, 0xf3dcb2);
      // the ring (visual + boom + people turning round): strength 0 = it pushes nothing, the knock below does
      ctx.features.shockwave?.spawn({ position: p, tier: 'small', reach: S.boomRadius + 10, strength: 0, pure: true, damage: false, source: 'teleport' });
      ctx.cameraRig.blastShake?.(0.35, 0.45, 4);
    } catch (err) {
      reportError('[arrival] boom fx failed', err);
    }
    try {
      this.player = ctx.game.mode === 'car' ? ctx.vehicle.chassis ?? null : null;
      reached = ctx.damage?.apply({ position: p, radius: S.boomRadius, innerRadius: S.boomInner, impulse: S.boomImpulse, kind: 'impact', source: 'teleport', skip: this.skip, normal: UP }) ?? 0;
      this.player = null;
      pushed = ctx.physics.applyRadialImpulse(p, S.boomRadius, S.boomImpulse, G.PROP | G.NPC | G.DEBRIS | G.PARKED, 0.7, S.boomInner);
    } catch (err) {
      this.player = null;
      reportError('[arrival] boom knock failed', err);
    }
    ctx.events.emit('vibrate', { pattern: [25, 30, 60] });
    this.last = { x: Math.round(p.x + ctx.origin.offset.x), z: Math.round(p.z + ctx.origin.offset.z), pushed, reached };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
  }
}

let sys: ArrivalBoom | null = null;
registerFeature({ name: NAME, ids: [], slot: 'fx', create: (ctx) => (sys = new ArrivalBoom(ctx)) });

registerAgentState('streaming', (ctx) => {
  const s = ctx.streaming as { json?: () => Record<string, unknown> } | undefined;
  return { ...(s?.json?.() ?? {}), booms: sys?.booms ?? 0, boom: sys?.last ?? null, slowPlaces: registry.placeStats(3) };
});

registerAgentCommand(
  'streaming',
  (args, _raw, ctx) => {
    const s = ctx.streaming;
    if (!s) return 'error: streaming is not available';
    const sub = (args[0] ?? 'stats').toLowerCase();
    if (sub === 'prefetch' || sub === 'warm') {
      const x = Number(args[1]);
      const z = Number(args[2]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return 'usage: streaming prefetch X Z (ABSOLUTE metres)';
      void s.prepare(x, z, { prefetch: true });
      return `warming ${Math.round(x)} ${Math.round(z)} up (coarse tiles + collider data, low priority, ~${CONFIG.streaming.prefetchS} s)`;
    }
    if (sub === 'places' || sub === 'providers') {
      // Z09-e: which place provider costs the arrivals (slowest call first)
      const st = registry.placeStats(Math.max(1, Math.min(60, Number(args[1]) || 12)));
      return ['place providers (ms: slowest · last · total, calls, held during arrivals):', ...st.map((p) => `  ${p.feature.padEnd(16)} ${p.maxMs} · ${p.lastMs} · ${p.totalMs}  ×${p.n}  held ${p.held}`)].join('\n');
    }
    if (sub === 'boom') {
      const h = ctx.control.handoff();
      sys?.boom(h.position);
      return sys ? `boom at the player (knock radius ${CONFIG.streaming.boomRadius} m, the player is spared)` : 'error: arrival feature off';
    }
    const j = (s as { json?: () => Record<string, unknown> }).json?.() ?? {};
    return `streaming ${JSON.stringify({ ...j, booms: sys?.booms ?? 0, boom: sys?.last ?? null })}`;
  },
  'streaming [stats] · last arrival time (ms from prepare to ready, timed out?), boost, counts · streaming prefetch X Z · warm a destination up (ABSOLUTE) · streaming places [n] · the place providers by cost (what freezes arrivals) · streaming boom · the arrival boom where you stand',
  { feature: NAME },
);
