import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DamageSystem } from './DamageSystem';
import type { GasTanks } from './GasTank';
import type { DamageKind, DebrisLook } from './types';
import { partDamageCommand } from '../../plane/breakup/partDamage'; // T7 hook (P03): damage <part> <amount>
import { runPileup } from './finaleCommand';

/** Where "ahead" is measured from: the thing the player controls (car, plane, on foot) or the camera. */
export function focusPose(ctx: GameContext, pos: THREE.Vector3, fwd: THREE.Vector3): void {
  const v = ctx.vehicle;
  const planeObj = ctx.game.mode === 'plane' ? ctx.planes?.cameraTarget?.object : null;
  const walk = ctx.walker?.focus;
  const cam = ctx.engine.camera;
  if (walk) {
    pos.copy(walk);
    cam.getWorldDirection(fwd);
  } else if (planeObj) {
    planeObj.getWorldPosition(pos);
    fwd.set(0, 0, 1).applyQuaternion(planeObj.getWorldQuaternion(new THREE.Quaternion()));
  } else if (v?.active && v.object) {
    pos.copy(v.state.position);
    fwd.copy(v.state.forward);
  } else {
    pos.copy(cam.position);
    cam.getWorldDirection(fwd);
  }
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, 1);
  fwd.normalize();
}

/** Ground (or deck) height under (x, z) near y. */
export function groundAt(ctx: GameContext, x: number, y: number, z: number): number {
  try {
    const w = ctx.world;
    const g = w.groundHeightNear ? w.groundHeightNear(x, y, z) : w.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

const KINDS: DamageKind[] = ['explosion', 'impact', 'bullet', 'beam', 'fire', 'electric', 'crush', 'lava', 'flood', 'shake'];

export const DAMAGE_DOC = `damage blast ahead 40 [r 14] [power 13] [kind explosion] · damage blast at X Z [r 30] [power 25] (X Z absolute) · damage chain road 400 [speed 120] [r 8] [power 10] [spacing 15] · damage tanks 6 [ahead 40] [spacing 7] · damage debris 30 [ahead 20] [size 0.8] · damage pile [ahead 20] [size 8] · damage restore · damage stats · damage <target | X Z> [expect broken|whole] (is it broken or whole? e.g. damage bridge, damage 2600 -2600) · damage pileup finale … | damage pileup crash … (= pileup finale / pileup crash: the pile-up that ends in the biggest blast)`;

/** `damage …` agent command. args = words after "damage". */
export function runDamageCommand(ctx: GameContext, sys: DamageSystem, tanks: GasTanks | null, args: string[]): string {
  const w = args.map((s) => s.toLowerCase());
  const sub = w[0] ?? 'stats';
  const num = (key: string, d: number): number => {
    const i = w.indexOf(key);
    if (i < 0) return d;
    const n = parseFloat(w[i + 1] ?? '');
    return Number.isFinite(n) ? n : d;
  };
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  focusPose(ctx, pos, fwd);
  const aheadPoint = (dist: number, out: THREE.Vector3): THREE.Vector3 => {
    out.copy(pos).addScaledVector(fwd, dist);
    out.y = groundAt(ctx, out.x, pos.y, out.z);
    return out;
  };
  switch (sub) {
    case 'stats':
    case 'state': {
      const s = sys.stats;
      return `hits ${s.hits}, reached ${s.reached}, destroyed ${s.destroyed}, bodies ${s.bodies}, instances ${s.instances}, piles ${s.piles} · registered ${s.registered}, pending ${sys.pendingCount}`;
    }
    // FR-0033: the pile-up finale (`pileup finale …` / `pileup crash …` arrive here from the traffic command)
    case 'pileup':
      return runPileup(ctx, sys.finale, args.slice(1));
    case 'finale':
      return runPileup(ctx, sys.finale, args);
    case 'restore':
    case 'repair':
    case 'reset': {
      sys.restoreAll();
      return 'destruction restored (destructibles rebuilt, debris and rubble cleared)';
    }
    case 'blast':
    case 'boom':
    case 'explode': {
      const r = Math.max(0.5, Math.min(5000, num('r', num('radius', 14))));
      const power = Math.max(0, Math.min(500, num('power', num('impulse', 13))));
      const kIdx = w.indexOf('kind');
      const kind = (kIdx >= 0 && KINDS.includes(w[kIdx + 1] as DamageKind) ? w[kIdx + 1] : 'explosion') as DamageKind;
      const at = new THREE.Vector3();
      const iAt = w.indexOf('at');
      if (iAt >= 0) {
        const ax = parseFloat(w[iAt + 1] ?? ''), az = parseFloat(w[iAt + 2] ?? '');
        if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: damage blast at X Z (absolute metres)';
        at.set(ax - ctx.origin.offset.x, 0, az - ctx.origin.offset.z);
        at.y = groundAt(ctx, at.x, pos.y, at.z);
      } else aheadPoint(num('ahead', 40), at);
      at.y += 1;
      const fx = ctx.fx as unknown as { blast?: (o: Record<string, unknown>) => unknown };
      if (kind === 'explosion' && typeof fx.blast === 'function') {
        // F01 present: its blast applies the damage itself (exactly one hit) and draws the layered explosion
        fx.blast({ position: at, radius: r, impulse: power, damage: true, source: 'agent' });
        return `blast r ${r} power ${power} at ${fmtAbs(ctx, at)} (F01)`;
      }
      const reached = kind === 'explosion'
        ? sys.blastNow({ position: at, radius: r, impulse: power, kind, source: 'agent', legacyEvent: true })
        : sys.apply({ position: at, radius: r, impulse: power, kind, source: 'agent' });
      return `${kind} r ${r} power ${power} at ${fmtAbs(ctx, at)} → reached ${reached}`;
    }
    case 'chain': {
      const len = Math.max(10, Math.min(3000, num('road', num('length', 400))));
      const speed = Math.max(1, num('speed', 120));
      const spacing = Math.max(2, num('spacing', 15));
      const r = Math.max(1, num('r', 8));
      const power = Math.max(0, num('power', 10));
      const pts: THREE.Vector3[] = [];
      const step = 20;
      for (let d = 15; d <= len + 15; d += step) {
        const p = aheadPoint(d, new THREE.Vector3());
        p.y += 1;
        pts.push(p);
      }
      const n = sys.chain({ points: pts, speed, spacing, input: { radius: r, impulse: power, kind: 'explosion', source: 'agent.chain', legacyEvent: true } });
      return `chain of ${n} blasts over ${len} m at ${speed} m/s (every ${spacing} m)`;
    }
    case 'tanks':
    case 'tank':
    case 'gastank':
    case 'gastanks': {
      if (!tanks) return 'error: gas tanks not ready';
      const n = Math.max(1, Math.min(24, Math.round(parseFloat(w[1] ?? '') || num('x', 6))));
      const ahead = num('ahead', 40);
      const spacing = Math.max(4.5, num('spacing', 7));
      const side = new THREE.Vector3(-fwd.z, 0, fwd.x);
      const yaw = Math.atan2(fwd.x, fwd.z);
      const p = new THREE.Vector3();
      for (let i = 0; i < n; i++) {
        const lat = (i % 2 === 0 ? 1 : -1) * spacing * 0.5;
        aheadPoint(ahead + i * spacing, p).addScaledVector(side, lat);
        p.y = groundAt(ctx, p.x, pos.y, p.z);
        tanks.spawn(p.x, p.y, p.z, yaw);
      }
      return `${n} propane spheres from ${ahead} m ahead (every ${spacing} m, zigzag). Hit one: the rest go off in a chain`;
    }
    case 'debris':
    case 'chunks': {
      const n = Math.max(1, Math.min(64, Math.round(parseFloat(w[1] ?? '') || 24)));
      const at = aheadPoint(num('ahead', 20), new THREE.Vector3());
      at.y += 3;
      const lookIdx = w.indexOf('look');
      const look = (lookIdx >= 0 ? w[lookIdx + 1] : 'concrete') as DebrisLook;
      const got = sys.debris.burst(at, { count: n, size: num('size', 0.8), look, speed: num('speed', 14), hot: num('hot', 1) });
      return `${got} hot chunks thrown at ${fmtAbs(ctx, at)} (${n - got} over the body budget)`;
    }
    case 'pile':
    case 'rubble': {
      const at = aheadPoint(num('ahead', 20), new THREE.Vector3());
      const size = Math.max(1, num('size', 8));
      const id = sys.rubble.addPile({ center: at, halfX: size * 0.6, halfZ: size * 0.5, height: Math.max(1.2, size * 0.3), yaw: Math.atan2(fwd.x, fwd.z), look: 'concrete', smoke: 12 });
      return id >= 0 ? `rubble pile ${size} m at ${fmtAbs(ctx, at)} (drivable)` : 'error: rubble not ready';
    }
    default:
      // T7 hook (P03): `damage engine2 40` = per-part damage on the plane you fly (the P03 film helper)
      if (/^(engine|wing|fin|tail|fuselage|cockpit|nose|canopy|gear|strut|left|right|middle|center|rear|front)/.test(sub)) return partDamageCommand(ctx, args);
      if (/^cell\d$/.test(sub) && ctx.commands.has('airship')) return ctx.commands.exec(`airship damage ${args.join(' ')}`); // T7 hook (P07): `damage cell3 200 fire` = the airship's gas cells
      // T5 hook (FR-0006): `damage bridge`, `damage 2600 -2600`: broken or whole?
      const state = ctx.features.bridges?.query(w);
      if (state) return state;
      return `error: unknown "damage ${sub}". ${DAMAGE_DOC}`;
  }
}

function fmtAbs(ctx: GameContext, p: THREE.Vector3): string {
  return `(${Math.round(p.x + ctx.origin.offset.x)}, ${Math.round(p.z + ctx.origin.offset.z)})`;
}
