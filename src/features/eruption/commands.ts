import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { ERUPTION_SCALES, RAISE_SIZES, type EruptionScale, type RaiseSize } from './config';
import { BombKind } from './Bombs';
import type { EruptionSystem } from './Eruption';
import type { VolcanoRec } from './types';
import { groundAbs, waterDepthAbs } from './volcanoes';

/** E01 video-maker commands: `erupt …` and `eruption …` (words arrive lowercased). */

export const ERUPT_DOC =
  'erupt <id|nearest> [puff|eruption|paroxysm] [delayS] — wake a volcano (nearest within 30 km; none = a volcano rises 6–9 km ahead first). ' +
  'Stages: unrest (12–25 s) → blast → ash column + lightning + lava bombs → pyroclastic flows → waning; paroxysm: the summit blows apart into a caldera. ' +
  'An erupting volcano + paroxysm = escalate. e.g. `erupt nearest paroxysm 4`. ' +
  '`erupt island [scale]` = the nearest volcanic island (one rises in the nearest sea when none is near); default paroxysm: ' +
  'its flank slides into the sea → tsunami + pumice rafts. Paroxysms of cones by the sea drop a flank too.';

export const ERUPTION_DOC =
  'eruption status | stop [id|all] | restore [id|all] | volcanoes | raise [small|big|huge|island] [ahead <m>|at <x> <z>] | go [air|rim|base|road|beach] [id|nearest|island] [jet|car] | bomb [n] | ' +
  'flank [id|nearest|island] [me] | wave [A0] [ahead <m>|at <x> <z>] | pumice [n] | sea. ' +
  'status → [{id, stage, t, columnTop, flows, flowRun, bombs, bombsLanded, physical, blastTrees, km}]. ' +
  'raise = god mode: a volcano (W06 cone, until B09 volcanic lands exist) rises out of the ground ahead or at ABSOLUTE x z; island = out of the nearest sea. ' +
  'flank = the sea-facing flank slides into the sea now (no eruption; `me` = the flank facing you): slab, splash, tsunami, islets. ' +
  'wave = a tsunami ring on the water ahead (E04 when it exists). sea → {slide, wave, pumice} status.';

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
  let scale: EruptionScale | null = null;
  let delay = 0;
  for (const a of w) {
    const s = pickScale(a);
    if (s) scale = s;
    else if (/^-?\d+(\.\d+)?s?$/.test(a)) delay = Math.max(0, parseFloat(a));
    else if (a) id = a;
  }
  if (id === 'island' || id === 'isle' || id === 'sea') return sys.eruptIsland(scale ?? 'paroxysm', delay);
  return sys.erupt(id, scale ?? 'eruption', delay);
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
    if (a === 'air' || a === 'rim' || a === 'base' || a === 'road' || a === 'crater' || a === 'beach' || a === 'shore') how = a;
    else if (a === 'jet' || a === 'car' || a === 'foot' || a === 'hero') as = a;
    else if (a) id = a;
  }
  const island = id === 'island' || id === 'isle';
  const cx = ctx.engine.camera.position.x + ctx.origin.offset.x, cz = ctx.engine.camera.position.z + ctx.origin.offset.z;
  let rec = id === 'nearest' ? (sys.volcanoes(cx, cz, 30000)[0] ?? null) : island ? (sys.volcanoes(cx, cz, 30000).find((v) => v.island) ?? null) : null;
  if (!rec && id !== 'nearest' && !island) rec = sys.volcanoes(0, 0, 1e9).find((v) => v.id === id) ?? null;
  if (!rec) {
    const size: RaiseSize = island ? 'island' : 'big';
    const spot = sys.raiseSpot(size);
    rec = spot ? sys.raise(spot.ax, spot.az, size) : null;
    if (!rec) return island ? 'error: no sea within 30 km for a volcanic island' : 'error: no volcano to go to (raise one: eruption raise)';
  }
  const H = Math.max(200, rec.peakY - rec.baseY);
  const a = Math.random() * Math.PI * 2;
  if (how === 'beach' || how === 'shore') {
    // the nearest dry shore across the water from the volcano (where its tsunami comes ashore): your side first
    let ux = cx - rec.ax, uz = cz - rec.az;
    const l = Math.sqrt(ux * ux + uz * uz);
    const a0 = l > 1 ? Math.atan2(ux, uz) : Math.random() * Math.PI * 2;
    for (let k = 0; k < 12; k++) {
      const a = a0 + (k & 1 ? 1 : -1) * Math.ceil(k / 2) * (Math.PI / 6);
      ux = Math.sin(a);
      uz = Math.cos(a);
      for (let d = rec.coneR * 1.6; d < 14000; d += 150) {
        const x = rec.ax + ux * d, z = rec.az + uz * d;
        if (waterDepthAbs(ctx, x, z) > 0.3) continue;
        const x2 = x + ux * 40, z2 = z + uz * 40;
        const rep = ctx.commands.exec(`teleport at ${Math.round(x2)} ${Math.round(z2)} exact heading ${Math.round(headingTo(x2, z2, rec.ax, rec.az))}${as ? ` as ${as}` : ''}`);
        return rep.startsWith('error') ? rep : `on the shore ${(d / 1000).toFixed(1)} km from ${rec.name}, facing it across the water · ${rep}`;
      }
    }
    if (!rec.island) how = 'base';
    else return `error: no shore within 14 km of ${rec.name} (open sea all round)`;
  }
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
      let size: RaiseSize = 'big';
      let at: { ax: number; az: number } | null = null;
      let ahead = 0;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if ((RAISE_SIZES as readonly string[]).includes(a)) size = a as RaiseSize;
        else if (a === 'isle' || a === 'sea') size = 'island';
        else if (a === 'at' && rest[i + 2] !== undefined) {
          at = { ax: parseFloat(rest[i + 1]), az: parseFloat(rest[i + 2]) };
          i += 2;
        } else if (a === 'ahead' && rest[i + 1] !== undefined) {
          ahead = parseFloat(rest[i + 1]) || 0;
          i++;
        }
      }
      const spot = at && Number.isFinite(at.ax) && Number.isFinite(at.az) ? at : sys.raiseSpot(size, ahead > 0 ? ahead : undefined);
      if (!spot) return size === 'island' ? 'error: no sea within 30 km wide enough for a volcanic island' : 'error: no room for a volcano there (city / airport / another volcano)';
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
    case 'flank':
    case 'slide':
    case 'collapse': {
      const off = ctx.origin.offset;
      const c = ctx.engine.camera.position;
      let id = 'nearest';
      let me = false;
      for (const a of rest) {
        if (a === 'me' || a === 'toward' || a === 'towards') me = true;
        else if (a) id = a;
      }
      if (id === 'island' || id === 'isle') id = sys.volcanoes(c.x + off.x, c.z + off.z, 30000).find((v) => v.island)?.id ?? 'nearest';
      let tx = 0, tz = 0;
      if (me) {
        const rec = sys.volcanoes(c.x + off.x, c.z + off.z, 30000).find((v) => id === 'nearest' || v.id === id);
        if (rec) {
          tx = c.x + off.x - rec.ax;
          tz = c.z + off.z - rec.az;
          const l = Math.sqrt(tx * tx + tz * tz) || 1;
          tx /= l;
          tz /= l;
        }
      }
      return sys.flank(id, tx, tz);
    }
    case 'wave':
    case 'tsunami': {
      let A0 = 40;
      let ahead = 2500;
      let at: { ax: number; az: number } | null = null;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === 'at' && rest[i + 2] !== undefined) {
          at = { ax: parseFloat(rest[i + 1]), az: parseFloat(rest[i + 2]) };
          i += 2;
        } else if (a === 'ahead' && rest[i + 1] !== undefined) {
          ahead = parseFloat(rest[i + 1]) || ahead;
          i++;
        } else if (a === 'small') A0 = 15;
        else if (a === 'big') A0 = 45;
        else if (a === 'mega') A0 = 90;
        else if (/^\d+(\.\d+)?$/.test(a)) A0 = parseFloat(a);
      }
      if (!at) {
        // the first open water ahead of the camera (then all round), ≥ 20 m deep
        const off = ctx.origin.offset;
        const cam = ctx.engine.camera;
        const c = cam.position;
        const dir = new THREE.Vector3();
        cam.getWorldDirection(dir);
        dir.y = 0;
        if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
        dir.normalize();
        search: for (const d of [ahead, ahead * 1.5, ahead * 2.2, ahead * 3]) {
          for (let k = 0; k < 16; k++) {
            const ang = (k & 1 ? 1 : -1) * Math.ceil(k / 2) * 0.35;
            const cs = Math.cos(ang), sn = Math.sin(ang);
            const ax = c.x + off.x + (dir.x * cs - dir.z * sn) * d, az = c.z + off.z + (dir.x * sn + dir.z * cs) * d;
            if (waterDepthAbs(ctx, ax, az) >= 20) {
              at = { ax, az };
              break search;
            }
          }
        }
      }
      if (!at || !Number.isFinite(at.ax) || !Number.isFinite(at.az)) return 'error: no open water (≥ 20 m deep) ahead: look at a sea or pass `at <x> <z>`';
      return sys.tsunami(at.ax, at.az, A0);
    }
    case 'pumice': {
      const n = Math.max(1, Math.min(16, parseInt(rest[0] ?? '8', 10) || 8));
      const off = ctx.origin.offset;
      const c = ctx.engine.camera.position;
      const rec = sys.volcanoes(c.x + off.x, c.z + off.z, 30000).find((v) => v.island);
      if (rec) {
        sys.pumice.around(rec.ax, rec.az, rec.coneR, n, 0);
        return `ok: ${n} pumice rafts drifting off ${rec.name}`;
      }
      const cam = ctx.engine.camera;
      const dir = new THREE.Vector3();
      cam.getWorldDirection(dir);
      dir.y = 0;
      if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
      dir.normalize();
      const ax = c.x + off.x + dir.x * 900, az = c.z + off.z + dir.z * 900;
      if (waterDepthAbs(ctx, ax, az) < 1) return 'error: no volcanic island near and no water 900 m ahead';
      sys.pumice.around(ax, az, 250, n, 0);
      return `ok: ${n} pumice rafts on the water ahead`;
    }
    case 'sea':
    case 'island':
      return JSON.stringify({ slide: sys.slide.status(), wave: sys.wave.status(), pumice: sys.pumice.count });
    default:
      return `error: ${ERUPTION_DOC}`;
  }
}
