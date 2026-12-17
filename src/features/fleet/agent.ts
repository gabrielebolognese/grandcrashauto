import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { G, groups } from '../../core/Physics';
import { FLEET } from './config';
import type { FleetSystem } from './FleetSystem';
import type { FleetVehicle } from './FleetVehicle';
import { setNextBecome } from './playable';
import { FLEET_FINISHES, finishCode } from './render/FleetMaterial';
import type { FleetSpawnOpts, FleetVehicleHandle } from './types';

/**
 * V01 · `fleet` command (video maker): list · spawn <id|random> [xN] [ahead M | sky | at X Z] [scale S] [color #hex]
 * [ai cruise|parked|none] [speed V] [wreck [smoulder S]] · rain [N] [id] [wreck] · wrecks [N] [id] [ahead M] · drive <id>
 * [scale S] [color #hex] · explode [all|N] · ai <mode> [speed] · repair · clear · stats · scale S.
 */

const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const UP = new THREE.Vector3(0, 1, 0);
const FWD = new THREE.Vector3(0, 0, 1);
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
/** Words that make a spawn a silent burnt-out wreck. */
const isWreckWord = (t: string) => t === 'wreck' || t === 'wrecked' || t === 'burnt';

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** The top of the actual ground collider at (x, z) (a ray from above), else the analytic ground height. */
function surfaceAt(ctx: GameContext, x: number, z: number, nearY: number): number {
  const g = groundAt(ctx, x, z);
  _p2.set(x, Math.max(g, nearY) + 40, z);
  const hit = ctx.physics.raycast(_p2, _down, 120, groups(G.ALL, G.WORLD));
  return hit ? _p2.y - hit.toi : g;
}

function opt(args: string[], key: string): string | undefined {
  const i = args.indexOf(key);
  return i >= 0 ? args[i + 1] : undefined;
}

export function fleetCommand(sys: FleetSystem, args: string[], raw: string, ctx: GameContext): string {
  const sub = args[0] ?? 'list';
  if (sub === 'list' || sub === 'help') {
    return `fleet defs (${sys.defs.length}): ${sys.defs.map((d) => `${d.id} (${d.name}, ${d.cls})`).join(' · ')}\n` +
      'fleet spawn <id|random> [xN] [ahead M | sky | at X Z] [scale 0.5–4] [color #hex] [gloss|metallic|matte|pearl|chrome] [ai cruise speed 20] [wreck [smoulder S]] · fleet rain [N] [id] [wreck] · fleet wrecks [N] [id] [ahead M] · fleet drive <id> [scale S] [color #hex] [chrome…] · fleet finish <gloss|metallic|matte|pearl|chrome|stock> [N|all] · fleet lineup · fleet explode [all|N] · fleet crush [all|N] · fleet smoke [all|N] [fire] · fleet ai cruise [speed] · fleet repair · fleet clear · fleet stats · fleet scale S';
  }
  if (sub === 'stats') return JSON.stringify({ ...sys.stats, ...sys.extraStats });
  if (sub === 'lineup') return lineup(sys, ctx);
  if (sub === 'wrecks' || sub === 'aftermath') return wrecks(sys, args, ctx);
  if (sub === 'preview') {
    const id = args[1] ?? 'off';
    if (id === 'off' || id === 'none') {
      FLEET.preview = '';
      return 'preview off';
    }
    const d = sys.def(id);
    if (!d) return `error: unknown vehicle "${id}" — fleet list`;
    FLEET.preview = d.id;
    return `preview: ${d.name} on a turntable next to you (fleet preview off)`;
  }
  if (sub === 'siren' || sub === 'tow' || sub === 'spray' || sub === 'sprinkle') return sys.jobs ? sys.jobs.command(sub, args) : 'error: fleet not initialised';
  if (sub === 'clear') {
    const n = sys.vehicles.length;
    sys.clear();
    return `cleared ${n} spawned vehicles`;
  }
  if (sub === 'scale') {
    const s = num(args[1]);
    if (!Number.isFinite(s)) return `spawn scale is ${FLEET.spawnScale}`;
    FLEET.spawnScale = THREE.MathUtils.clamp(s, 0.5, 4);
    return `spawn scale ${FLEET.spawnScale} (Spawn menu, become)`;
  }
  if (sub === 'repair') {
    let n = 0;
    for (const v of sys.vehicles) {
      if (v.destructible) v.destructible.restore();
      v.repair();
      n++;
    }
    return `repaired ${n} vehicles`;
  }
  if (sub === 'ai') {
    const mode = (args[1] ?? 'cruise') as 'parked' | 'cruise' | 'none';
    if (mode !== 'parked' && mode !== 'cruise' && mode !== 'none') return 'error: fleet ai parked|cruise|none [speed m/s]';
    const sp = Number.isFinite(num(args[2])) ? num(args[2]) : mode === 'cruise' ? 16 : 0;
    for (const v of sys.vehicles) v.setAi(mode, sp);
    return `${sys.vehicles.length} vehicles: ai ${mode}${mode === 'cruise' ? ` at ${sp} m/s` : ''}`;
  }
  if (sub === 'goto' || sub === 'chase' || sub === 'stop') {
    // ASK-T2-mxrg6lr5: driveTo / stop for every spawned vehicle (goto <place | me | X Z> · chase = ram the player)
    const live = sys.vehicles.filter((v) => v.alive && !v.dead && v.body);
    if (!live.length) return 'error: no spawned vehicles (fleet spawn … first)';
    if (sub === 'stop') {
      for (const v of live) v.stop();
      return `${live.length} vehicles braking to a stop`;
    }
    const si = args.indexOf('speed');
    const sp = si >= 0 && Number.isFinite(num(args[si + 1])) ? THREE.MathUtils.clamp(num(args[si + 1]), 1, 80) : sub === 'chase' ? 22 : 16;
    const words = args.slice(1).filter((_, i) => si < 0 || (i + 1 !== si && i + 1 !== si + 1));
    if (sub === 'chase' || !words.length || words[0] === 'me') {
      const me = playerPose(ctx);
      for (const v of live) {
        v.driveTo(me.position.x, me.position.z, sp);
        if (sub === 'chase') v.chase = true;
      }
      return sub === 'chase' ? `${live.length} vehicles hunting you at ${sp} m/s (fleet stop calls them off)` : `${live.length} vehicles driving to you at ${sp} m/s`;
    }
    const t = ctx.commands.findTarget(words[0] === 'at' ? words.slice(1) : words);
    if (!t) return `error: no place "${words.join(' ')}" (places lists them, or X Z absolute, or me)`;
    const o = ctx.origin.offset;
    for (const v of live) v.driveTo(t.x - o.x, t.z - o.z, sp);
    return `${live.length} vehicles driving to ${t.name} at ${sp} m/s`;
  }
  if (sub === 'crush') {
    // V05: flatten the nearest spawned vehicles (a monster truck's work)
    const me = playerPose(ctx);
    const list = sys.vehicles.filter((v) => v.alive && v.glass < 3).sort((a, b) => a.position.distanceToSquared(me.position) - b.position.distanceToSquared(me.position));
    const n = args[1] === 'all' ? list.length : Math.max(1, Math.min(list.length, Number.isFinite(num(args[1])) ? num(args[1]) : 1));
    for (let i = 0; i < n; i++) list[i].crush();
    return n ? `crushed ${n} vehicles flat` : 'error: no spawned vehicles to crush (fleet spawn … first)';
  }
  if (sub === 'smoke' || sub === 'engine') {
    // V05-b: the nearest spawned vehicles' engines smoke (fire = black smoke + flame licks: the slow death)
    const me = playerPose(ctx);
    const lvl = args.includes('fire') || args.includes('burn') ? 2 : 1;
    const list = sys.vehicles.filter((v) => v.alive && !v.dead && v.def.engine.torquePerT > 0).sort((a, b) => a.position.distanceToSquared(me.position) - b.position.distanceToSquared(me.position));
    const nArg = args.find((a) => a === 'all' || Number.isFinite(num(a)));
    const n = nArg === 'all' ? list.length : Math.max(1, Math.min(list.length, nArg ? num(nArg) : 1));
    let done = 0;
    for (let i = 0; i < n; i++) if (sys.damage2.setEngine(list[i], lvl)) done++;
    return done ? `${done} engines ${lvl === 2 ? 'pouring black smoke, flames under the hood' : 'smoking'} (they limp, hazards blinking)` : 'error: no spawned vehicles with an engine nearby (fleet spawn … first)';
  }
  if (sub === 'explode') {
    const me = playerPose(ctx);
    const list = sys.vehicles.filter((v) => v.alive && !v.dead).sort((a, b) => a.position.distanceToSquared(me.position) - b.position.distanceToSquared(me.position));
    const n = args[1] === 'all' ? list.length : Math.max(1, Math.min(list.length, Number.isFinite(num(args[1])) ? num(args[1]) : 1));
    for (let i = 0; i < n; i++) list[i].explode();
    return n ? `exploded ${n} vehicles` : 'error: no spawned vehicles to explode (fleet spawn … first)';
  }
  if (sub === 'drive') {
    const id = args[1] ?? 'sedan';
    const def = id === 'random' ? sys.randomDef() : sys.def(id);
    if (!def) return `error: unknown vehicle "${id}" — fleet list`;
    const s = num(opt(args, 'scale'));
    const col = rawColor(raw);
    setNextBecome(Number.isFinite(s) ? THREE.MathUtils.clamp(s, 0.5, 4) : 0, col ?? '', finishArg(args) ?? '');
    return ctx.commands.exec(`become fleet.${def.id}`);
  }
  if (sub === 'finish' || sub === 'paint') {
    // S04-b: re-finish the driven generated car + the N nearest spawned ones (gloss metallic matte pearl chrome stock)
    const f = finishArg(args.slice(1)) ?? args[1];
    if (!f || !(FLEET_FINISHES as string[]).includes(f)) return `error: fleet finish <${FLEET_FINISHES.join('|')}> [N|all]`;
    const code = finishCode(f);
    let done = 0;
    const vis = ctx.vehicle.visual as { setFinish?(c: number): void } | null;
    if (vis?.setFinish) {
      vis.setFinish(code);
      done++;
    }
    const me = playerPose(ctx);
    const list = sys.vehicles.filter((v) => v.alive).sort((a, b) => a.position.distanceToSquared(me.position) - b.position.distanceToSquared(me.position));
    const nArg = args.find((a, i) => i >= 2 && (a === 'all' || Number.isFinite(num(a))));
    const n = nArg === 'all' ? list.length : Math.min(list.length, nArg ? num(nArg) : vis?.setFinish ? 0 : 1);
    for (let i = 0; i < n; i++) list[i].batch.setFinish(list[i].slot, code);
    done += n;
    return done ? `${done} vehicle${done === 1 ? '' : 's'} refinished ${f}` : 'error: no generated vehicle to refinish (fleet drive … / fleet spawn … first)';
  }
  if (sub === 'rain') {
    const n = Math.max(1, Math.min(60, Number.isFinite(num(args[1])) ? num(args[1]) : 20));
    const id = args.find((a, i) => i >= 1 && !/^\d/.test(a) && a !== 'scale' && !isWreckWord(a)) ?? 'random';
    const wreck = args.some(isWreckWord);
    const s = num(opt(args, 'scale'));
    const me = playerPose(ctx);
    _f.copy(me.forward);
    const base = _p.copy(me.position).addScaledVector(_f, 26);
    let ok = 0;
    const GOLD = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) {
      const r = 4.2 * Math.sqrt(i + 0.5);
      const a = i * GOLD;
      const x = base.x + Math.cos(a) * r, z = base.z + Math.sin(a) * r;
      const g = groundAt(ctx, x, z);
      const y = Math.max(g, me.position.y) + FLEET.rainHeight * (0.75 + ((i * 7.31) % 1) * 0.6);
      // wrecks: the first three trail smoke on the way down (pooled wreck fires)
      const h = sys.spawn(id, { position: { x, y, z }, yaw: Math.random() * Math.PI * 2 }, { velocity: _v.set(0, -6 - Math.random() * 4, 0), scale: Number.isFinite(s) ? s : undefined, wreck: wreck || undefined, smoulder: wreck && ok >= 3 ? 0 : undefined });
      if (!h) continue;
      ok++;
      h.body?.setAngvel({ x: (Math.random() - 0.5) * 1.6, y: (Math.random() - 0.5) * 1.2, z: (Math.random() - 0.5) * 1.6 }, true);
    }
    return ok ? `raining ${ok} ${wreck ? 'burnt-out wrecks' : 'vehicles'} ${Math.round(FLEET.rainHeight)} m above ${Math.round(base.distanceTo(me.position))} m ahead` : 'error: nothing spawned';
  }
  if (sub === 'spawn' || sys.def(sub) || sub === 'random' || isWreckWord(sub)) {
    const a = sub === 'spawn' ? args.slice(1) : args;
    const id = a[0] === undefined || isWreckWord(a[0]) ? 'random' : a[0];
    if (id !== 'random' && !sys.def(id)) return `error: unknown vehicle "${id}" — fleet list`;
    const o: FleetSpawnOpts = {};
    if (a.some(isWreckWord)) {
      o.wreck = true;
      const sm = num(opt(a, 'smoulder') ?? opt(a, 'smolder'));
      if (Number.isFinite(sm)) o.smoulder = Math.max(0, sm);
    }
    const s = num(opt(a, 'scale'));
    if (Number.isFinite(s)) o.scale = THREE.MathUtils.clamp(s, 0.5, 4);
    else if (FLEET.spawnScale !== 1) o.scale = FLEET.spawnScale;
    const col = rawColor(raw);
    if (col) o.color = col;
    const fin = finishArg(a);
    if (fin) o.finish = fin;
    const ai = opt(a, 'ai');
    if (ai === 'cruise' || ai === 'parked' || ai === 'none') o.ai = ai;
    const sp = num(opt(a, 'speed'));
    if (Number.isFinite(sp)) o.speed = sp;
    if (o.ai === 'cruise' && o.speed === undefined) o.speed = 16;
    const xa = a.find((t) => /^x\d+$/.test(t));
    const n = Math.max(1, Math.min(60, xa ? parseInt(xa.slice(1), 10) : 1));
    const sky = a.includes('sky');
    const me = playerPose(ctx);
    _f.copy(me.forward);
    _r.set(-_f.z, 0, _f.x); // right of the forward direction
    const def = id === 'random' ? null : sys.def(id);
    const width = (def?.body.width ?? 2) * (o.scale ?? 1) + 1.4;
    const len = (def?.body.length ?? 5) * (o.scale ?? 1);
    const aheadI = a.indexOf('ahead');
    const behindI = a.indexOf('behind');
    const at = a.indexOf('at');
    const base = _p;
    const off = ctx.origin.offset;
    if (at >= 0 && Number.isFinite(num(a[at + 1])) && Number.isFinite(num(a[at + 2]))) base.set(num(a[at + 1]) - off.x, 0, num(a[at + 2]) - off.z);
    else if (behindI >= 0) base.copy(me.position).addScaledVector(_f, -(Number.isFinite(num(a[behindI + 1])) ? num(a[behindI + 1]) : 8 + len));
    else base.copy(me.position).addScaledVector(_f, aheadI >= 0 && Number.isFinite(num(a[aheadI + 1])) ? num(a[aheadI + 1]) : 8 + len);
    let ok = 0;
    for (let i = 0; i < n; i++) {
      // a row across the road (side by side), sky = spread + high
      const k = i - (n - 1) / 2;
      const x = base.x + _r.x * k * width * (sky ? 1.3 : 1);
      const z = base.z + _r.z * k * width * (sky ? 1.3 : 1);
      const g = groundAt(ctx, x, z);
      const y = sky ? Math.max(g, me.position.y) + 25 + (i % 5) * 6 : g;
      if (sky) o.velocity = _v.set(0, -4, 0);
      const h = sys.spawn(id, { position: { x, y, z }, yaw: me.yaw }, o);
      if (h) ok++;
    }
    return ok ? `spawned ${ok}× ${o.wreck ? 'burnt-out ' : ''}${def?.name ?? 'random vehicles'}${o.scale && o.scale !== 1 ? ` at scale ${o.scale}` : ''}` : 'error: could not spawn';
  }
  return `error: unknown fleet command "${sub}" — fleet help`;
}

/**
 * V02 · `fleet lineup`: every def in three rows (small cars in front, buses and trucks at the back), 8 m apart,
 * staggered, each one turned to face the camera, in its signature colour. A second lineup replaces the first.
 */
const lined: FleetVehicleHandle[] = [];
function lineup(sys: FleetSystem, ctx: GameContext): string {
  for (const h of lined) if (h.alive) h.despawn();
  lined.length = 0;
  const defs = sys.defs.filter((d) => d.cls !== 'trailer' && d.cls !== 'machine' && !d.hidden).slice();
  defs.sort((a, b) => a.body.length * a.body.height * a.body.width - b.body.length * b.body.height * b.body.width);
  const me = playerPose(ctx);
  _f.copy(me.forward);
  _f.y = 0;
  if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
  _f.normalize();
  _r.set(-_f.z, 0, _f.x);
  const cam = ctx.engine.camera.position;
  const rows = 3;
  const per = Math.ceil(defs.length / rows);
  let n = 0;
  defs.forEach((d, i) => {
    const row = Math.floor(i / per);
    const inRow = Math.min(per, defs.length - row * per);
    const k = (i % per) - (inRow - 1) / 2 + (row % 2 ? 0.5 : 0);
    const x = me.position.x + _f.x * (36 + row * 16) + _r.x * k * 8;
    const z = me.position.z + _f.z * (36 + row * 16) + _r.z * k * 8;
    const yaw = Math.atan2(cam.x - x, cam.z - z);
    const h = sys.spawn(d.id, { position: { x, y: surfaceAt(ctx, x, z, me.position.y), z }, yaw }, { color: d.body.palette[0], ai: 'parked' });
    if (h) {
      lined.push(h);
      n++;
    }
  });
  return n ? `lineup: ${n} vehicles in ${rows} rows 36–68 m ahead, facing the camera (fleet clear removes them)` : 'error: nothing spawned';
}

/**
 * V01-wrecks · `fleet wrecks [N] [id] [ahead M] [scale S]`: the aftermath. N silent burnt-out wrecks (default 8, ≤ 24)
 * strewn along the road ahead in two staggered lanes: skewed, ~30 % on their roofs, ~15 % on their sides, scorched
 * ground under each, the nearest three still smoking. Real bodies: blasts push them, `fleet repair` restores them.
 */
function wrecks(sys: FleetSystem, args: string[], ctx: GameContext): string {
  const nArg = num(args[1]);
  const n = Math.round(THREE.MathUtils.clamp(Number.isFinite(nArg) ? nArg : 8, 1, 24));
  const id = args.find((t, i) => i >= 1 && !/^[\d.-]/.test(t) && t !== 'ahead' && t !== 'scale' && !!sys.def(t)) ?? 'random';
  const ah = num(opt(args, 'ahead'));
  const start = Number.isFinite(ah) ? Math.max(4, ah) : 16;
  const sc = num(opt(args, 'scale'));
  const scale = Number.isFinite(sc) ? THREE.MathUtils.clamp(sc, 0.5, 4) : FLEET.spawnScale !== 1 ? FLEET.spawnScale : undefined;
  const s = scale ?? 1;
  const me = playerPose(ctx);
  _f.copy(me.forward);
  _f.y = 0;
  if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
  _f.normalize();
  _r.set(-_f.z, 0, _f.x);
  let ok = 0;
  let flipped = 0;
  let far = start;
  for (let i = 0; i < n; i++) {
    const lane = i % 2 ? 1 : -1;
    const along = start + i * 7 * s + (Math.random() - 0.5) * 3 * s;
    const across = lane * (2 + Math.random() * 1.8) * s;
    const x = me.position.x + _f.x * along + _r.x * across;
    const z = me.position.z + _f.z * along + _r.z * across;
    const g = surfaceAt(ctx, x, z, me.position.y);
    const yaw = me.yaw + (Math.random() - 0.5) * 1.5 + (Math.random() < 0.2 ? Math.PI : 0);
    const h = sys.spawn(id, { position: { x, y: g, z }, yaw }, { wreck: true, smoulder: ok < 3 ? undefined : 0, ai: 'none', scale });
    if (!h) continue;
    ok++;
    far = along;
    ctx.fx.scorch?.(_p.set(x, g + 0.02, z), UP, (2.4 + Math.random() * 1.4) * s);
    const roll = Math.random();
    if (roll < 0.45) {
      // on its roof (roll π about its own nose axis) or on a side (± π/2): dropped from just above its resting height
      const v = h as FleetVehicle;
      const b = v.def.body;
      const onSide = roll >= 0.3;
      _q.setFromAxisAngle(UP, yaw).multiply(_q2.setFromAxisAngle(FWD, onSide ? (Math.random() < 0.5 ? 0.5 : -0.5) * Math.PI : Math.PI));
      _p.set(x, g + (onSide ? b.width * 0.5 : b.height) * v.scale + 0.15, z);
      v.teleport(_p, _q);
      flipped++;
    }
  }
  return ok
    ? `aftermath: ${ok} burnt-out wrecks ${Math.round(start)}–${Math.round(far)} m ahead (${flipped} on their roofs / sides, ${Math.min(3, ok)} still smoking; fleet repair restores them, fleet clear removes them)`
    : 'error: nothing spawned';
}

/** S04-b: `finish chrome` or a bare finish word (gloss metallic matte pearl chrome). */
function finishArg(a: readonly string[]): string | undefined {
  const i = a.indexOf('finish');
  if (i >= 0 && a[i + 1] && (FLEET_FINISHES as string[]).includes(a[i + 1])) return a[i + 1];
  return a.find((t) => t !== 'stock' && (FLEET_FINISHES as string[]).includes(t));
}

/** The colour as typed (args are lowercased; '#ff7a6b' survives but keep the raw spelling). */
function rawColor(raw: string): string | undefined {
  const m = raw.match(/(?:color|colour)\s+(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3}|[a-zA-Z]+)/);
  return m ? m[1] : undefined;
}
