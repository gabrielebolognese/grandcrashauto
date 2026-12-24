import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import { playerPose } from '../../game/coreCommands';
import { len2 } from '../../core/math';
import type { BridgeSystem } from './BridgeSystem';

/**
 * FR-0006 · `damage <target | X Z>`: is it broken or whole? The first word of the answer is always `broken:`, `whole:`
 * or `unknown:` (a scene checks before it films). Bridges answer loaded or not; everything else is what D01 has there.
 */
const KINDS: readonly DestructibleKind[] = ['building', 'structure', 'wonder', 'ship', 'plane', 'train', 'pipe', 'trailer', 'vehicle', 'tree', 'misc'];
/** a gap farther than this from the asked point is another part of a long bridge */
const NEAR_GAP = 400;
const found: DestructibleHandle[] = [];

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function brokenHandle(h: DestructibleHandle): boolean {
  if (h.dead) return true;
  if (h.partHp) for (let i = 0; i < h.partHp.length; i++) if (h.partHp[i] <= 0) return true;
  return false;
}

function bridgeLine(sys: BridgeSystem, ax: number, az: number, reach: number, whole: boolean): string | null {
  const b = sys.statusAt(ax, az, reach);
  if (!b) return null;
  if (!b.breakable) return `whole: ${b.name} cannot break (too short, or a ramp / rest stop stands on it)`;
  const count = `${b.decksDown}/${b.decks} deck pieces down, ${b.piersDown}/${b.piers} piers gone`;
  const load = b.loaded ? 'loaded' : 'seen from afar (not loaded in detail)';
  if (!b.decksDown && !b.piersDown) return `whole: ${b.name} · ${count} · ${load}`;
  if (!whole && b.gap > NEAR_GAP) return `whole: ${b.name} stands here, its nearest gap is ${km(b.gap)} away · ${count} · ${load}`;
  return `broken: ${b.name} · ${count} · nearest gap ${km(b.gap)} from there · ${load}`;
}

/**
 * null = the words name nothing (the caller prints its usage). `… expect broken|whole`: any other answer comes back as
 * `error: …`, so the recorder's --strict drops the take there and then instead of filming a whole bridge.
 */
export function damageQuery(ctx: GameContext, sys: BridgeSystem, words: string[], lastBridge: { x: number; z: number } | null): string | null {
  const k = words.lastIndexOf('expect');
  const want = k >= 0 ? words[k + 1] : '';
  if (k >= 0 && want !== 'broken' && want !== 'whole') return 'error: damage <target | X Z> expect broken|whole';
  const out = answer(ctx, sys, k >= 0 ? words.slice(0, k) : words, lastBridge);
  return !out || k < 0 || out.startsWith(want + ':') ? out : `error: expected ${want}, but ${out}`;
}

function answer(ctx: GameContext, sys: BridgeSystem, words: string[], lastBridge: { x: number; z: number } | null): string | null {
  const o = ctx.origin.offset;
  const q = words.join(' ').trim().replace(/^(on |of |the |nearest )+/, '');
  if (/^(bridge|viaduct|bridge pier|pier|pylon|bridge pylon|bridge tower)s?$/.test(q)) {
    const p = playerPose(ctx).position;
    const px = p.x + o.x, pz = p.z + o.z;
    // the bridge the scene aimed at last (`bombs 30 on bridge`), as long as you are still around it
    const aim = lastBridge && len2(lastBridge.x - px, lastBridge.z - pz) < 3000 ? lastBridge : null;
    return (aim && bridgeLine(sys, aim.x, aim.z, 80, true)) || bridgeLine(sys, px, pz, 6000, true) || 'unknown: no bridge on the roads known within 6 km (they may still be loading: wait 1 and ask again)';
  }
  const t = ctx.commands.findTarget(q.split(/\s+/));
  if (!t) return null;
  const line = bridgeLine(sys, t.x, t.z, 60, false);
  if (line) return line;
  const x = t.x - o.x, z = t.z - o.z;
  const y = ctx.commands.aimAt(t.x, t.z) ?? ctx.world.groundHeightAt(x, z);
  const n = ctx.damage?.query(new THREE.Vector3(x, y, z), 40, found, KINDS) ?? 0;
  const holes = ctx.craters?.cratersNear?.(t.x, t.z, 40) ?? 0;
  const road = holes ? ` · ${holes} crater${holes > 1 ? 's' : ''} within 40 m` : '';
  if (n) {
    let best = found[0], bd = Infinity, down = 0;
    for (let i = 0; i < n; i++) {
      const h = found[i];
      if (brokenHandle(h)) down++;
      const d = len2(h.spec.center.x - x, h.spec.center.z - z);
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    const out = `${brokenHandle(best) ? 'broken' : 'whole'}: ${best.spec.kind} ${km(bd)} from ${t.name} · ${down}/${n} things within 40 m broken${road}`;
    found.length = 0;
    return out;
  }
  if (holes) return `broken: the ground at ${t.name}${road}`;
  const hw = ctx.highways as unknown as { isReady?: (x: number, z: number, r: number) => boolean } | undefined;
  const p = ctx.engine.camera.position;
  if (len2(p.x - x, p.z - z) > 3000 || hw?.isReady?.(x, z, 60) === false) return `unknown: ${t.name} is not loaded (${km(len2(p.x - x, p.z - z))} from the camera): go there or wait, then ask again`;
  return `whole: nothing broken within 40 m of ${t.name}`;
}
