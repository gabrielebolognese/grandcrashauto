import type { GameContext } from '../../game/contracts';
import { ERUPTION_SCALES, type EruptionScale } from './config';
import { BombKind } from './Bombs';
import type { EruptionSystem } from './Eruption';
import type { VolcanoRec } from './types';
import { groundAbs } from './volcanoes';

/** E01 video-maker commands: `erupt …` and `eruption …` (words arrive lowercased). */

export const ERUPT_DOC =
  'erupt <id|nearest> [puff|eruption|paroxysm] [delayS] — wake a volcano (nearest within 30 km; none = a volcano rises 6–9 km ahead first). ' +
  'Stages: unrest (12–25 s) → blast → ash column + lightning + lava bombs → pyroclastic flows → waning; paroxysm: the summit blows apart into a caldera. ' +
  'An erupting volcano + paroxysm = escalate. e.g. `erupt nearest paroxysm 4`';

export const ERUPTION_DOC =
  'eruption status | stop [id|all] | restore [id|all] | volcanoes | raise [small|big|huge] [ahead <m>|at <x> <z>] | go [air|rim|base|road] [id|nearest] [jet|car] | bomb [n]. ' +
  'status → [{id, stage, t, columnTop, flows, flowRun, bombs, bombsLanded, physical, blastTrees, km}]. ' +
  'raise = god mode: a volcano (W06 cone, until B09 volcanic lands exist) rises out of the ground ahead or at ABSOLUTE x z.';

const headingTo = (ax: number, az: number, bx: number, bz: number): number => (((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI) + 360) % 360;

function pickScale(w: string | undefined): EruptionScale | null {
  if (!w) return null;
  if ((ERUPTION_SCALES as readonly string[]).includes(w)) return w as EruptionScale;
  if (w === 'small' || w === 'strombolian') return 'puff';
  if (w === 'big' || w === 'plinian') return 'eruption';
  if (w === 'blow' || w === 'huge' || w === 'max') return 'paroxysm';
  return null;
}

export function eruptCommand(sys: EruptionSystem | null, w: string[]): string {
  if (!sys) return 'error: eruptions are off';
  let id = 'nearest';
  let scale: EruptionScale = 'eruption';
  let delay = 0;
  for (const a of w) {
    const s = pickScale(a);
    if (s) scale = s;
    else if (/^-?\d+(\.\d+)?s?$/.test(a)) delay = Math.max(0, parseFloat(a));
    else if (a) id = a;
  }
  return sys.erupt(id, scale, delay);
}

function describe(r: VolcanoRec, ctx: GameContext): string {
  const off = ctx.origin.offset;
  const c = ctx.engine.camera.position;
  const km = Math.sqrt((r.ax - off.x - c.x) ** 2 + (r.az - off.z - c.z) ** 2) / 1000;
  return `${r.id} "${r.name}" ${r.state}${r.local ? ' (raised)' : ''} · ${km.toFixed(1)} km · peak ${Math.round(r.peakY)} m, cone R ${(r.coneR / 1000).toFixed(1)} km, crater R ${Math.round(r.craterR)} m · at ${Math.round(r.ax)} ${Math.round(r.az)}`;
}

function go(sys: EruptionSystem, ctx: GameContext, w: string[]): string {
  let how = 'air';
  let id = 'nearest';
  let as = '';
  for (const a of w) {
    if (a === 'air' || a === 'rim' || a === 'base' || a === 'road' || a === 'crater') how = a;
    else if (a === 'jet' || a === 'car' || a === 'foot' || a === 'hero') as = a;
    else if (a) id = a;
  }
  let rec = id === 'nearest' ? (sys.volcanoes(ctx.engine.camera.position.x + ctx.origin.offset.x, ctx.engine.camera.position.z + ctx.origin.offset.z, 30000)[0] ?? null) : null;
  if (!rec && id !== 'nearest') rec = sys.volcanoes(0, 0, 1e9).find((v) => v.id === id) ?? null;
  if (!rec) {
    const spot = sys.raiseSpot('big');
    rec = spot ? sys.raise(spot.ax, spot.az, 'big') : null;
    if (!rec) return 'error: no volcano to go to (raise one: eruption raise)';
  }
  const H = Math.max(200, rec.peakY - rec.baseY);
  const a = Math.random() * Math.PI * 2;
  if (how === 'rim' || how === 'crater') {
    const r = rec.craterR * 1.25;
    const x = rec.ax + Math.sin(a) * r, z = rec.az + Math.cos(a) * r;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact y ${(groundAbs(ctx, x, z) + 1.5).toFixed(1)} heading ${Math.round(headingTo(x, z, rec.ax, rec.az))}${as ? ` as ${as}` : ''}`);
    return rep.startsWith('error') ? rep : `on the rim of ${rec.name}, the crater below you · ${rep}`;
  }
  if (how === 'base' || how === 'road') {
    const r = rec.coneR * 1.05;
    const x = rec.ax + Math.sin(a) * r, z = rec.az + Math.cos(a) * r;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact heading ${Math.round(headingTo(rec.ax, rec.az, x, z))}${as ? ` as ${as}` : ''}`);
    return rep.startsWith('error') ? rep : `at the foot of ${rec.name}, facing away (the flows will come from behind) · ${rep}`;
  }
  const back = Math.max(5000, rec.coneR * 2.2);
  const x = rec.ax + Math.sin(a) * back, z = rec.az + Math.cos(a) * back;
  const agl = Math.round(Math.max(900, H * 0.9));
  const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${agl} heading ${Math.round(headingTo(x, z, rec.ax, rec.az))} ${as || 'jet'}`);
  return rep.startsWith('error') ? rep : `${rec.name} dead ahead, ${(back / 1000).toFixed(1)} km out at ${agl} m · ${rep}`;
}

export function eruptionCommand(sys: EruptionSystem | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: eruptions are off';
  const sub = w[0] ?? 'status';
  const rest = w.slice(1);
  switch (sub) {
    case 'status':
    case 'info':
      return JSON.stringify(sys.status());
    case 'stop':
      return `ok: ${sys.stop(rest[0])} eruption(s) winding down`;
    case 'restore':
      return `ok: ${sys.restore(rest[0] ?? 'all')} eruption(s) cleared${!rest[0] || rest[0] === 'all' ? ', raised volcanoes gone (restore the world to heal the terrain: god → world → restore)' : ''}`;
    case 'volcanoes':
    case 'list': {
      const off = ctx.origin.offset;
      const c = ctx.engine.camera.position;
      const list = sys.volcanoes(c.x + off.x, c.z + off.z, 1e9);
      return list.length ? list.slice(0, 12).map((r) => describe(r, ctx)).join('\n') : 'no volcanoes yet: `eruption raise` or `erupt nearest`';
    }
    case 'raise': {
      let size: 'small' | 'big' | 'huge' = 'big';
      let at: { ax: number; az: number } | null = null;
      let ahead = 0;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === 'small' || a === 'big' || a === 'huge') size = a;
        else if (a === 'at' && rest[i + 2] !== undefined) {
          at = { ax: parseFloat(rest[i + 1]), az: parseFloat(rest[i + 2]) };
          i += 2;
        } else if (a === 'ahead' && rest[i + 1] !== undefined) {
          ahead = parseFloat(rest[i + 1]) || 0;
          i++;
        }
      }
      const spot = at && Number.isFinite(at.ax) && Number.isFinite(at.az) ? at : sys.raiseSpot(size, ahead > 0 ? ahead : undefined);
      if (!spot) return 'error: no room for a volcano there (city / airport / another volcano)';
      const rec = sys.raise(spot.ax, spot.az, size);
      return rec ? `ok: ${describe(rec, ctx)}` : 'error: cannot raise a volcano there (flat zone or overlapping another cone)';
    }
    case 'go':
      return go(sys, ctx, rest);
    case 'bomb':
    case 'bombs': {
      const n = Math.max(1, Math.min(40, parseInt(rest[0] ?? '6', 10) || 6));
      const off = ctx.origin.offset;
      const c = ctx.engine.camera.position;
      const rec = sys.volcanoes(c.x + off.x, c.z + off.z, 30000)[0];
      if (!rec) return 'error: no volcano within 30 km';
      let k = 0;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const el = 1.0 + Math.random() * 0.4;
        const sp = 90 + Math.random() * 110;
        const c = Math.cos(el) * sp;
        if (sys.bombs.launch(rec.ax - off.x, rec.rimY + 20, rec.az - off.z, Math.cos(a) * c, Math.sin(el) * sp, Math.sin(a) * c, 2 + Math.random() * 6, BombKind.Bomb)) k++;
      }
      return `ok: ${k} lava bombs thrown from ${rec.name}`;
    }
    default:
      return `error: ${ERUPTION_DOC}`;
  }
}
