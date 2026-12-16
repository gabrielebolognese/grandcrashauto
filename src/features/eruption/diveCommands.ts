import type { GameContext } from '../../game/contracts';
import type { PlaneTypeId } from '../../plane/types';
import { EC } from './config';
import type { EruptionSystem } from './Eruption';
import type { VolcanoRec } from './types';
import { groundAbs } from './volcanoes';

/** E02 video-maker command `craterdive …` (words arrive lowercased). */

export const CRATERDIVE_DOC =
  'craterdive <prop|bizjet|airliner|jumbo|viper|hammerhead|wraith> [id|nearest] [speedKmh] [skim] — a plane 4 km out, 500 m over the rim, ' +
  "on an autopilot that dives into the volcano's lava lake: heat shimmer and an orange sky past the rim, the updraft kick, instruments " +
  'flickering, the paint blistering black, engines catching fire, the lava crown splash, then the volcano answers 3–6 s later ' +
  '(puff < 20 MJ, eruption < 2 GJ, eruption that spits the burning wreck back out ≥ 2 GJ, paroxysm after 3 dives in 2 min). ' +
  'Touch the stick to take over. skim = the volcano elevator (level just over the rim: the thermal updraft throws the plane up). ' +
  '`craterdive car [id]` = your car on the rim, shoved over the edge into the lava lake (a puff answers and coughs it back up). ' +
  '`craterdive status` → {inZone, heat, lavaContact, energyMJ, answer, volcano, autopilot, contactKmh, engineFires, updraft, spit}. ' +
  '`craterdive off` = autopilot off. No volcano within 30 km: one rises ahead first (huge for airliner / jumbo).';

const ALIAS: Record<string, PlaneTypeId> = {
  prop: 'prop', propeller: 'prop', small: 'prop',
  bizjet: 'bizjet', jet: 'bizjet', private: 'bizjet',
  airliner: 'airliner', liner: 'airliner',
  jumbo: 'jumbo',
  viper: 'viper', fighter: 'viper', hammerhead: 'hammerhead', wraith: 'wraith',
};
const NAME: Record<string, string> = { prop: 'Prop plane', bizjet: 'Private jet', airliner: 'Airliner', jumbo: 'Jumbo', viper: 'Viper', hammerhead: 'Hammerhead', wraith: 'Wraith' };
/** Default dive speeds (km/h): a jumbo at 450 carries ≈ 2.5 GJ into the lake (spit-back). */
const SPEED: Record<string, number> = { prop: 260, bizjet: 430, airliner: 430, jumbo: 450, viper: 620, hammerhead: 600, wraith: 650 };

const headingTo = (ax: number, az: number, bx: number, bz: number): number => (((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI) + 360) % 360;

/** The volcano to dive into: an id, else the nearest within 30 km, else one raised ahead (huge for big planes). */
function target(sys: EruptionSystem, ctx: GameContext, id: string, big: boolean): VolcanoRec | string {
  const off = ctx.origin.offset;
  const c = ctx.engine.camera.position;
  if (id !== 'nearest' && id !== 'near') return sys.getVolcano(id) ?? `error: no volcano "${id}" (try: eruption volcanoes)`;
  const rec = sys.volcanoes(c.x + off.x, c.z + off.z, EC.raise.searchR)[0];
  if (rec) return rec;
  const spot = sys.raiseSpot(big ? 'huge' : 'big') ?? sys.raiseSpot('big');
  const raised = spot ? sys.raise(spot.ax, spot.az, big ? 'huge' : 'big') : null;
  return raised ?? 'error: no volcano within 30 km and no room to raise one ahead (city / airport in the way?)';
}

export function craterdiveCommand(sys: EruptionSystem | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: eruptions are off';
  const dive = sys.dive;
  const sub = w[0] ?? 'jumbo';
  if (sub === 'status' || sub === 'info') return JSON.stringify(dive.status());
  if (sub === 'off' || sub === 'stop' || sub === 'release') {
    const had = dive.autopilot;
    dive.releaseAp();
    return had ? 'ok: crater-dive autopilot off, you have the controls' : 'ok: no crater-dive autopilot running';
  }
  let type: PlaneTypeId | 'car' = 'jumbo';
  let id = 'nearest';
  let kmh = NaN;
  let skim = false;
  for (const a of w) {
    if (a === 'car' || a === 'drive') type = 'car';
    else if (ALIAS[a]) type = ALIAS[a];
    else if (a === 'skim' || a === 'elevator' || a === 'lift') skim = true;
    else if (/^\d+(\.\d+)?(kmh)?$/.test(a)) kmh = parseFloat(a);
    else if (a === 'dive' || a === 'kmh') continue;
    else if (a) id = a;
  }
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.state !== 'driving') return 'error: cannot start now (menu / garage)';
  const r = target(sys, ctx, id, type === 'airliner' || type === 'jumbo');
  if (typeof r === 'string') return r;
  const rec = r;
  const off = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  // come in from your side of the volcano
  let ux = cam.x + off.x - rec.ax, uz = cam.z + off.z - rec.az;
  let l = Math.sqrt(ux * ux + uz * uz);
  if (l < 1500) {
    const a = Math.random() * Math.PI * 2;
    ux = Math.sin(a);
    uz = Math.cos(a);
    l = 1;
  }
  ux /= l;
  uz /= l;
  if (type === 'car') {
    const d = rec.craterR * 1.04;
    const x = rec.ax + ux * d, z = rec.az + uz * d;
    const y = groundAbs(ctx, x, z) + 1.5;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact y ${y.toFixed(1)} heading ${Math.round(headingTo(x, z, rec.ax, rec.az))} as car`);
    if (rep.startsWith('error')) return rep;
    dive.armCarPush(rec.id);
    return `ok: your car on the rim of ${rec.name}, the lava lake ${Math.round(rec.rimY - rec.lavaY)} m below: over the edge in a moment (or drive in yourself) · ${rep}`;
  }
  const P = ctx.planes;
  if (!P?.spawnAir) return 'error: planes are unavailable';
  const D = EC.dive;
  const dist = D.spawnDist + rec.craterR;
  const sx = rec.ax + ux * dist, sz = rec.az + uz * dist;
  const g = groundAbs(ctx, sx, sz);
  const alt = rec.rimY + (skim ? 160 : D.spawnUp);
  const agl = Math.max(150, alt - g);
  const sp = (Number.isFinite(kmh) && kmh > 50 ? kmh : SPEED[type] ?? 430) / 3.6;
  P.spawnAir(type, sx - off.x, sz - off.z, agl, -ux, -uz, sp);
  if (!P.active || P.currentType !== type) return 'error: could not start the flight';
  dive.engage(rec, type, sp, skim);
  const eta = dist / sp;
  return (
    `ok: ${NAME[type] ?? type} ${(dist / 1000).toFixed(1)} km from ${rec.name} (${rec.id}), ${Math.round(g + agl)} m up (${Math.round(agl)} m over the ground), ` +
    `${Math.round(sp * 3.6)} km/h, autopilot ${skim ? 'skimming the crater: the volcano elevator' : 'diving into the lava lake'} in ≈ ${eta.toFixed(0)} s · touch the stick to take over`
  );
}
