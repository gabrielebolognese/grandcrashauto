import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { SS } from './config';
import type { StormStrike } from './StormStrike';

const _v = new THREE.Vector3();

const PARTS = ['wingL1', 'wingL2', 'wingL3', 'wingR1', 'wingR2', 'wingR3', 'engine1', 'engine2', 'engine3', 'engine4', 'fin', 'nose', 'tailplaneL', 'tailplaneR', 'cockpit', 'fuselageFwd', 'fuselageCenter', 'fuselageRear', 'tailCone', 'strutL', 'strutR'];
const PART_BY_LOWER = new Map(PARTS.map((p) => [p.toLowerCase(), p]));
/** Agent words arrive lowercased: map them back to canonical part names (wingl3 → wingL3, tail → fin). */
function canonicalPart(words: string[]): string | undefined {
  for (const w of words) {
    const p = PART_BY_LOWER.get(w) ?? (w === 'tail' ? 'fin' : w === 'engine' ? 'engine1' : undefined);
    if (p) return p;
  }
  return undefined;
}

export const LIGHTNING_DOC =
  'lightning strike [here|crosshair|plane|car|sky [id]|<x> <z>] [super] [part] · lightning magnet on [s]|off · lightning rate 0.2..5 · lightning sprite · lightning status';

/** Video-maker command table for `lightning …` (F05 adds `around`, `ball`, `crowd|tree|me` to the same table). */
export function runLightning(S: StormStrike, args: string[], ctx: GameContext): string {
  const w = args.map((a) => a.toLowerCase());
  if (w[0] === 'lightning') w.shift();
  const sub = w[0] ?? 'status';
  switch (sub) {
    case 'strike':
    case 'bolt': {
      const rest = w.slice(1);
      const sup = rest.includes('super') || rest.includes('superbolt');
      const words = rest.filter((x) => x !== 'super' && x !== 'superbolt');
      const where = words[0] ?? 'crosshair';
      const partArg = canonicalPart(words.slice(1).concat(words.slice(0, 1)));
      if (where === 'plane' || where === 'me' && ctx.game.mode === 'plane') {
        const pl = S.planes.player();
        if (!pl) return 'error: no plane flying (fly airliner first)';
        if (!pl.tracked.body) return S.strikePlayer(sup) ? 'struck your wreck' : 'error: no bolt slot free';
        if (partArg && !S.planes.attached(pl.visual, partArg)) return `error: part ${partArg} is not on the plane (gone or unknown)`;
        const warn = !rest.includes('nowarn');
        return S.strike({ to: ctx.planes.state.position, plane: pl.tracked, part: partArg, superbolt: sup, warn, source: 'command' })
          ? `${warn ? "St. Elmo's fire on your plane… bolt in ~1.5 s" : 'bolt into your plane'}${partArg ? ` (${partArg})` : ''}${sup ? ' · SUPERBOLT' : ''}`
          : 'error: no bolt slot free';
      }
      if (where === 'sky') {
        const sky = ctx.missiles?.sky ?? [];
        const id = words[1] ? parseInt(words[1], 10) : NaN;
        const cam = ctx.engine.camera.position;
        const o = ctx.origin.offset;
        let best = sky.find((p) => p.id === id && !p.hit) ?? null;
        if (!best) {
          let bd = Infinity;
          for (const p of sky) {
            if (p.hit) continue;
            const d = Math.hypot(p.ax - o.x - cam.x, p.alt - cam.y, p.az - o.z - cam.z);
            if (d < bd) {
              bd = d;
              best = p;
            }
          }
        }
        if (!best) return 'error: no sky traffic';
        return S.strike({ to: _v.set(best.ax - o.x, best.alt, best.az - o.z), skyPlaneId: best.id, part: partArg, superbolt: sup, source: 'command' })
          ? `St. Elmo's fire on sky plane #${best.id} ${best.name}${sup ? ' · SUPERBOLT' : ''}`
          : 'error: no bolt slot free';
      }
      if (where === 'car') {
        if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return 'error: not in a car';
        const p = ctx.vehicle.state.position;
        return S.strike({ to: _v.set(p.x, p.y + 1.2, p.z), target: 'car', superbolt: sup, source: 'command' }) ? `bolt into your car${sup ? ' · SUPERBOLT' : ''}` : 'error: no bolt slot free';
      }
      if (where === 'here' || where === 'me') {
        if (where === 'me') return S.strikePlayer(sup) ? 'bolt at you' : 'error: no bolt slot free';
        const cam = ctx.engine.camera.position;
        const p = ctx.game.mode === 'plane' ? ctx.planes.state.position : ctx.vehicle.active ? ctx.vehicle.state.position : cam;
        const gy = S.targeting.ground(p.x, p.z);
        return S.strike({ to: _v.set(p.x + 12, gy, p.z + 8), superbolt: sup, source: 'command' }) ? `bolt beside you${sup ? ' · SUPERBOLT' : ''}` : 'error: no bolt slot free';
      }
      if (where === 'crosshair' || where === 'ahead') return S.strikeCrosshair(sup) ? `bolt at the crosshair${sup ? ' · SUPERBOLT' : ''}` : 'error: no bolt slot free';
      const x = parseFloat(words[0] ?? '');
      const z = parseFloat(words[1] ?? '');
      if (Number.isFinite(x) && Number.isFinite(z)) {
        const o = ctx.origin.offset;
        const lx = x - o.x, lz = z - o.z;
        return S.strike({ to: _v.set(lx, S.targeting.ground(lx, lz), lz), superbolt: sup, source: 'command' }) ? `bolt at ${Math.round(x)} ${Math.round(z)}` : 'error: no bolt slot free';
      }
      return `error: ${LIGHTNING_DOC}`;
    }
    case 'magnet': {
      const on = w[1] !== 'off' && w[1] !== '0';
      S.magnet = on;
      const secs = parseFloat(w[2] ?? '');
      S.magnetLeft = on && Number.isFinite(secs) && secs > 0 ? secs : Infinity;
      if (on) ctx.events.emit('toast', { text: '🧲 Lightning magnet ON: the storm is coming for you', ms: 1600 });
      return `magnet ${on ? 'on' : 'off'}${on && Number.isFinite(S.magnetLeft) ? ` for ${S.magnetLeft} s` : ''}`;
    }
    case 'rate': {
      const r = parseFloat(w[1] ?? '');
      if (!Number.isFinite(r)) return `rate ${SS.rate} (lightning rate 0.2..5)`;
      S.rate = r;
      return `rate ${SS.rate}`;
    }
    case 'sprite':
      return S.sprite() ? 'red sprite above the storm' : 'error: no bolt slot free';
    case 'status':
      return JSON.stringify(S.status());
    default:
      return `error: ${LIGHTNING_DOC}`;
  }
}
