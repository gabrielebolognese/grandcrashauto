/**
 * T7-N01 · DREADNOUGHT (feature 'dreadnought'): the Tempest-class battleship (270 m, three triple 40 cm turrets, 34 km
 * of range) and the Corsair-class cruiser, both SH01 ship types (designs in ships/models/designs/warships.ts, drive /
 * sink / split through SH02 / SH03). This feature owns their guns: turrets, fire control, shells, the range finder, the
 * shell / turret cams, magazines, the AI squadrons, the bombardment chaos and the full fleet salvo.
 * Public: `ctx.features.dreadnought` (DreadApi). Commands `dreadnought`, `dread`, `broadside`, `salvo`, `squadron`,
 * `bombard`, `battleline`. Codex T7-N01.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, type PlaceDef, type SpawnHandle } from '../../game/registry';
import type { WeaponDef } from '../weapons/types';
import { naturalHeightAbs } from '../../missiles/ground';
import { SHIP_SPECS } from '../ships/config';
import { DN } from './config';
import { DreadSystem, type Battery, type Tgt, type War } from './Dread';
import { RangeFinder, farRay } from './RangeFinder';
import { ShellCam, TurretCam, WideCam } from './Cams';
import { Squadron } from './Squadron';

const NAME = 'dreadnought';

export interface DreadApi {
  /** Every non-hostile warship (yours included) fires its main battery at one ABSOLUTE point: time on target. */
  fleetSalvo(ax: number, az: number): string;
  /** A hostile dreadnought shells a town (words = a place phrase, default the nearest city). */
  bombard(words?: string[], minutes?: number): string;
  /** An AI squadron of n warships. */
  squadron(n: number, team?: 'hostile' | 'friendly', types?: ('dreadnought' | 'cruiser')[]): string;
  /** Live warships: id, type, team, salvos. */
  list(): { id: string; type: string; team: string; salvos: number }[];
}

declare module '../../game/features' {
  interface FeatureMap {
    dreadnought: DreadApi;
  }
}

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();

class DreadFeature implements FeatureSystem, DreadApi {
  readonly name = NAME;
  readonly core: DreadSystem;
  readonly rf: RangeFinder;
  readonly sq: Squadron;
  readonly shellCam: ShellCam;
  readonly turretCam: TurretCam;
  readonly wideCam: WideCam;
  private counterT = -1;
  private counterS = '';
  private lastCam = -1e9;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.core = new DreadSystem(ctx);
    this.rf = new RangeFinder(ctx, this.core);
    this.sq = new Squadron(ctx, this.core);
    this.shellCam = new ShellCam(ctx, this.core);
    this.turretCam = new TurretCam(ctx, this.core);
    this.wideCam = new WideCam(ctx, this.core);
    const inp = ctx.input;
    const M = ['ship'] as const;
    const helm = () => !!this.core.mine;
    inp.registerAction(`${NAME}.turretCam`, { label: 'Warship: turret camera (rides the lead gun)', keys: ['KeyG'], pad: ['HORN'], modes: M, when: helm });
    inp.registerAction(`${NAME}.target`, { label: 'Warship: next target in the arc (ship / plane / building)', keys: ['KeyV'], modes: M, when: helm });
    inp.registerAction(`${NAME}.fleet`, { label: 'Warship: FULL FLEET SALVO at the crosshair (every friendly ship, time on target)', keys: ['KeyB'], pad: ['BRAKE'], modes: M, when: helm });
    ctx.ui.addButton({
      id: `${NAME}.salvo`, slot: 'r6', label: 'SALVO', icon: '💥', modes: M, touchOnly: true,
      visible: () => !!this.core.mine,
      onPress: () => this.toast(this.fleetAtCrosshair()),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.core.init();
    this.rf.init();
    this.core.onLeadShell = (w, seq, aim, tof) => {
      _p.copy(w.pos);
      this.shellCam.start(seq, aim, tof, _p);
    };
    this.registerWeapons();
    this.offs.push(ctx.events.on('carReset', () => this.shellCam.stop()));
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.rf.dispose();
    this.shellCam.stop();
    this.core.dispose();
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.core.update(dt);
    this.sq.update(dt);
    this.rf.update(dt);
    const inp = ctx.input;
    if (inp.pressed(`${NAME}.turretCam`)) this.toast(this.turretCam.toggle() ? '🎥 turret camera · G again to leave' : '🎥 turret camera off');
    if (inp.pressed(`${NAME}.target`)) {
      const w = this.core.mine;
      if (w) {
        this.rf.mark.valid = false;
        this.toast(`🎯 ${this.core.nextTarget(w)}`);
      }
    }
    if (inp.pressed(`${NAME}.fleet`)) this.toast(this.fleetAtCrosshair());
    this.core.render();
  }

  uiUpdate(): void {
    this.rf.uiUpdate();
  }

  /** God items: a report as a toast, a gca script. */
  ctx_toast(t: string): void {
    this.toast(t);
  }

  runCmd(c: string): void {
    void this.ctx.commands.run(c);
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, '✗ '), ms: 1800 });
  }

  // ─────────────────────────────── aiming ───────────────────────────────

  /** Where you aim: the range-finder mark (kept after a release), a V target, else the camera ray over the sea / land. */
  private aimAbs(w: War, b: Battery, out: { ax: number; ay: number; az: number; tgt: Tgt | null }): boolean {
    const c = this.core;
    out.tgt = c.playerTgt;
    if (out.tgt && c.tgtPos(out.tgt, _p, _d)) {
      const off = this.ctx.origin.offset;
      out.ax = _p.x + off.x;
      out.ay = _p.y;
      out.az = _p.z + off.z;
      return true;
    }
    out.tgt = null;
    if (c.fixedMark) {
      out.ax = c.fixedMark.ax;
      out.ay = c.fixedMark.ay;
      out.az = c.fixedMark.az;
      return true;
    }
    if (this.rf.mark.valid && (this.rf.active || c.clock - this.rf.mark.t < 30)) {
      out.ax = this.rf.mark.ax;
      out.ay = this.rf.mark.ay;
      out.az = this.rf.mark.az;
      return true;
    }
    const cam = this.ctx.engine.camera;
    _d.set(0, 0, -1).applyQuaternion(cam.quaternion);
    if (!farRay(this.ctx, cam.position, _d, c.reach(w, b) * 1.2, _p)) return false;
    const off = this.ctx.origin.offset;
    out.ax = _p.x + off.x;
    out.ay = _p.y;
    out.az = _p.z + off.z;
    return true;
  }

  private readonly A = { ax: 0, ay: 0, az: 0, tgt: null as Tgt | null };

  private playerFire(id: string, aimLocal: THREE.Vector3, skyTarget: number | undefined): void {
    const c = this.core;
    const w = c.mine;
    if (!w) {
      this.toast('✗ take the helm of a Tempest or a Corsair first (ship dreadnought)');
      return;
    }
    const off = this.ctx.origin.offset;
    if (id === 'dread.main' || id === 'dread.secondary') {
      const b: Battery = id === 'dread.main' ? 'main' : 'secondary';
      if (w.orders[b]) return; // already laying / firing
      if (!this.aimAbs(w, b, this.A)) {
        this.toast('✗ no fall of shot: aim lower (at the sea or the land), or hold RMB for the range finder');
        return;
      }
      const R = Math.sqrt((this.A.ax - off.x - w.pos.x) ** 2 + (this.A.az - off.z - w.pos.z) ** 2);
      if (R > c.reach(w, b)) {
        this.toast(`✗ ${(R / 1000).toFixed(1)} km: out of range (${(c.reach(w, b) / 1000).toFixed(0)} km)`);
        return;
      }
      const cam = b === 'main' && DN.shellCam && R > 8000 && c.clock - this.lastCam > 45;
      if (cam) this.lastCam = c.clock;
      if (!c.order(w, b, this.A.ax, this.A.ay, this.A.az, { tgt: this.A.tgt, cam })) this.toast('✗ that battery is gone');
      else {
        const rl = c.reloadLeft(w, b);
        this.toast(`🔥 ${b === 'main' ? 'BROADSIDE' : 'secondaries'} · ${(R / 1000).toFixed(1)} km · ${rl > 0.5 ? `reloading: fires in ${Math.ceil(rl)} s` : c.status(w, b)}`);
      }
      return;
    }
    if (id === 'dread.flak') {
      const t: Tgt | null = skyTarget !== undefined ? { kind: 'sky', id: skyTarget } : null;
      c.flak(w, aimLocal, t);
      return;
    }
    if (id === 'dread.starshell') {
      if (!this.aimAbs(w, 'secondary', this.A)) _p.copy(aimLocal);
      else _p.set(this.A.ax - off.x, this.A.ay, this.A.az - off.z);
      c.starShell(w, _p);
      return;
    }
    if (id === 'dread.torpedo') {
      if (!this.aimAbs(w, 'secondary', this.A)) _p.copy(aimLocal);
      else _p.set(this.A.ax - off.x, 0, this.A.az - off.z);
      if (!c.torpedoes(w, _p)) this.toast('⟳ torpedo tubes reloading');
    }
  }

  private registerWeapons(): void {
    const W = this.ctx.weapons;
    if (!W) return;
    const zoom = (d: 1 | -1) => this.rf.zoomStep(d);
    const counter = (b: Battery) => () => {
      const w = this.core.mine;
      if (!w) return null;
      if (this.core.clock - this.counterT > 0.25 || this.counterT < 0) {
        this.counterT = this.core.clock;
        this.counterS = this.core.status(w, b);
      }
      return this.counterS;
    };
    const base = {
      hosts: [], mag: 99, reloadS: 0,
      projectile: { kind: 'ballistic' as const, speed: DN.mainSpeed, life: 1 },
      sound: 'none' as const,
    };
    const custom = (wf: import('../weapons/types').WeaponFireContext) => this.playerFire(wf.def.id, wf.aim, wf.target?.skyId);
    const defs: WeaponDef[] = [
      {
        ...base, id: 'dread.main', name: 'Main battery', icon: '💥', category: 'launcher', fire: { mode: 'semi', rate: 2, spreadRad: 0 }, alt: 'mark',
        hit: { kind: 'explosion', radius: 22, impulse: 9e5, fx: 'huge' }, custom, onWheel: zoom, onCycle: (d) => zoom(d), counter: counter('main'),
        altText: () => (this.rf.active ? 'FIRE ON RELEASE' : 'RANGE'),
        blurb: 'Nine 40 cm guns (Corsair: six 20 cm): fire at the crosshair or the range-finder mark, 34 km. Hold ALT = range finder, release = fire.',
      },
      {
        ...base, id: 'dread.secondary', name: 'Secondaries', icon: '🔸', category: 'launcher', fire: { mode: 'semi', rate: 2, spreadRad: 0 }, alt: 'mark',
        hit: { kind: 'explosion', radius: 7, impulse: 9e4, fx: 'big' }, custom, onWheel: zoom, onCycle: (d) => zoom(d), counter: counter('secondary'),
        blurb: 'Six twin 15 cm mounts: fast, 18 km, for close work.',
      },
      {
        ...base, id: 'dread.flak', name: 'Flak', icon: '🎆', category: 'gun', fire: { mode: 'auto', rate: 10, spreadRad: 0 }, alt: 'lock',
        lock: { range: 6000, cone: 0.12, time: 0.8, kinds: ['plane', 'heli'] },
        hit: { kind: 'explosion', radius: 8, impulse: 5000, fx: 'medium' }, custom, projectile: { kind: 'ballistic', speed: DN.flakSpeed, life: 1 },
        blurb: 'A forest of flak mounts: black bursts fused on the lead point of a sky plane (ALT = lock).',
      },
      {
        ...base, id: 'dread.starshell', name: 'Star shell', icon: '✨', category: 'tool', fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none',
        hit: { kind: 'fire', radius: 1, impulse: 0, fx: 'none' }, custom,
        blurb: 'A parachute flare 500 m over the aim point: it lights the night for 40 s.',
      },
      {
        ...base, id: 'dread.torpedo', name: 'Torpedoes', icon: '🐟', category: 'launcher', fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none',
        hit: { kind: 'explosion', radius: 18, impulse: 9e5, fx: 'huge' }, custom,
        blurb: 'Corsair: a spread of four at 45 kn. Under the keel: a huge hole, a 25 % chance she breaks in two.',
      },
    ];
    for (const d of defs) W.registerWeapon(d);
  }

  // ─────────────────────────────── the API ───────────────────────────────

  fleetAtCrosshair(): string {
    const w = this.core.mine;
    if (!w) return 'error: take the helm of a warship first';
    if (!this.aimAbs(w, 'main', this.A)) return 'error: no fall of shot at the crosshair: aim at the sea or the land';
    return this.fleetSalvo(this.A.ax, this.A.az);
  }

  fleetSalvo(ax: number, az: number): string {
    const c = this.core;
    const off = this.ctx.origin.offset;
    const ay = this.ctx.commands.aimAt(ax, az) ?? naturalHeightAbs(ax, az);
    // every non-hostile warship with a main battery in reach: the time of flight of each → staggered so all land at once
    const ships: { w: War; tof: number }[] = [];
    for (const w of c.list) {
      if (w.team === 'hostile') continue;
      const dx = ax - off.x - w.pos.x;
      const dz = az - off.z - w.pos.z;
      const R = Math.sqrt(dx * dx + dz * dz);
      if (R > c.reach(w, 'main')) continue;
      const v = w.type === 'cruiser' ? DN.cruiserSpeed : DN.mainSpeed;
      ships.push({ w, tof: R / (v * 0.55) });
    }
    if (!ships.length) return 'error: no friendly warship has the range (34 km Tempest, 27 km Corsair)';
    // the turrets need time to train: everyone fires at hold + (maxTof − tof)
    let maxTof = 0;
    for (const s of ships) maxTof = Math.max(maxTof, s.tof);
    const hold = c.clock + 9;
    let guns = 0;
    for (const s of ships) {
      if (c.order(s.w, 'main', ax, ay, az, { holdUntil: hold + (maxTof - s.tof), cam: s.w.team === 'player' })) {
        for (const m of s.w.mounts) if (m.def.battery === 'main') guns += m.def.guns;
      }
    }
    this.ctx.events.emit('toast', { text: `💥 FULL FLEET SALVO · ${ships.length} ship${ships.length > 1 ? 's' : ''}, ${guns} guns · time on target`, ms: 2600 });
    return `fleet salvo: ${ships.length} ships, ${guns} guns at ${Math.round(ax)} ${Math.round(az)} · all land together in ≈ ${Math.round(9 + maxTof)} s`;
  }

  bombard(words: string[] = [], minutes = DN.bombardS / 60): string {
    return this.sq.bombard(words, minutes);
  }

  squadron(n: number, team: 'hostile' | 'friendly' = 'hostile', types: ('dreadnought' | 'cruiser')[] = ['dreadnought', 'cruiser', 'cruiser']): string {
    return this.sq.spawn(n, team, types);
  }

  list(): { id: string; type: string; team: string; salvos: number }[] {
    return this.core.list.map((w) => ({ id: w.id, type: w.type, team: w.team, salvos: w.salvos }));
  }

  /** One-line info. */
  info(): string {
    const c = this.core;
    const ws = c.list.map((w) => `#${w.id} ${w.type} ${w.team} main ${c.status(w, 'main')}`).join(' · ');
    return `${c.list.length} warships${ws ? `: ${ws}` : ''} · shells in the air ${c.shells.n} · salvos ${c.salvos} · magazines ${c.magazines} · bombarding ${this.sq.bombarding}`;
  }
}

let feat: DreadFeature | null = null;

registerFeature({
  name: NAME,
  ids: ['T7-N01'],
  slot: 'postVehicle',
  order: 2,
  create: (ctx) => (feat = new DreadFeature(ctx)),
});

// ─────────────────────────────── commands ───────────────────────────────

const words = (a: string[]) => a.filter((x) => x.length);

/** A ship target from words: '#12', 'ship 12', 'ship nearest'. */
function shipTgt(a: string[]): Tgt | null {
  const s = feat?.core.ships;
  if (!s) return null;
  const w0 = a[0] === 'ship' ? a[1] : a[0];
  if (!w0) return null;
  const id = w0.replace(/^#/, '');
  if ((a[0] === 'ship' || w0.startsWith('#')) && s.rec(id)) return { kind: 'ship', id };
  if (a[0] === 'ship' && (w0 === 'nearest' || !w0)) {
    const me = feat?.core.mine;
    const off = feat!.core.ctx.origin.offset;
    const n = me ? s.nearest(me.pos.x + off.x, me.pos.z + off.z, 40000) : null;
    if (n && n.id !== me?.id) return { kind: 'ship', id: n.id };
  }
  return null;
}

/** ABSOLUTE aim (x, y, z) from words: "x z", a ship, a place phrase. */
function aimOf(ctx: GameContext, a: string[]): { ax: number; ay: number; az: number; tgt: Tgt | null; name: string } | null {
  const nums = a.map(Number);
  if (a.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
    const ax = nums[0];
    const az = nums[1];
    return { ax, az, ay: ctx.commands.aimAt(ax, az) ?? naturalHeightAbs(ax, az), tgt: null, name: `${ax} ${az}` };
  }
  const t = shipTgt(a);
  if (t && feat && feat.core.tgtPos(t, _p, _d)) {
    const off = ctx.origin.offset;
    return { ax: _p.x + off.x, ay: _p.y, az: _p.z + off.z, tgt: t, name: `ship #${(t as { id: string }).id}` };
  }
  const f = ctx.commands.findTarget(a.length ? a : ['downtown']);
  if (!f) return null;
  return { ax: f.x, az: f.z, ay: ctx.commands.aimAt(f.x, f.z) ?? naturalHeightAbs(f.x, f.z), tgt: null, name: f.name };
}

/** Your warship, else the nearest non-hostile one (any distance). */
function shooter(): War | null {
  const c = feat?.core;
  if (!c) return null;
  if (c.mine) return c.mine;
  const cam = c.ctx.engine.camera.position;
  let best: War | null = null;
  let bd = Infinity;
  for (const w of c.list) {
    if (w.team === 'hostile') continue;
    const d = w.pos.distanceToSquared(cam);
    if (d < bd) {
      bd = d;
      best = w;
    }
  }
  return best;
}

registerAgentCommand('broadside', (a, _raw, ctx) => {
  const c = feat?.core;
  if (!c) return 'error: the dreadnought feature is off';
  const w = shooter();
  if (!w) return 'error: no warship (dreadnought spawn, or ship dreadnought to drive one)';
  const sec = a[0] === 'secondary' || a[0] === 'secondaries';
  const rest = words(sec ? a.slice(1) : a);
  const t = aimOf(ctx, rest);
  if (!t) return `error: no such target "${rest.join(' ')}" (a place, "x z" ABSOLUTE, "ship 12")`;
  const b: Battery = sec ? 'secondary' : 'main';
  const off = ctx.origin.offset;
  const R = Math.sqrt((t.ax - off.x - w.pos.x) ** 2 + (t.az - off.z - w.pos.z) ** 2);
  if (R > c.reach(w, b)) return `error: ${t.name} is ${(R / 1000).toFixed(1)} km away: out of range (${(c.reach(w, b) / 1000).toFixed(0)} km)`;
  if (!c.order(w, b, t.ax, t.ay, t.az, { tgt: t.tgt, cam: !sec && R > 6000 && DN.shellCam })) return 'error: that battery is gone';
  return `🔥 ${sec ? 'secondaries' : 'broadside'} from #${w.id} ${SHIP_SPECS[w.type].name} at ${t.name}: ${(R / 1000).toFixed(1)} km, turrets ${c.status(w, b)} (they train first: up to ${Math.round(300 / DN.trainDegS)} s), shells land ≈ ${Math.round(R / 600)} s after they fire`;
}, 'broadside [secondary] <place words | x z ABSOLUTE | ship <id|nearest>> — your warship (or the nearest friendly one) trains its main battery and fires one broadside; the SHELL CAM rides the lead round beyond 6 km', { feature: NAME });

registerAgentCommand('salvo', (a, _raw, ctx) => {
  if (!feat) return 'error: the dreadnought feature is off';
  if (a[0] !== 'fleet') return 'error: salvo fleet <place words | x z> — every friendly warship fires at one point, all shells land in one second';
  const t = aimOf(ctx, words(a.slice(1)));
  if (!t) return 'error: no such target';
  return feat.fleetSalvo(t.ax, t.az);
}, 'salvo fleet <place words | x z ABSOLUTE> — FULL FLEET SALVO: every non-hostile warship (yours included) fires its main battery at one point, staggered so every shell lands in the same second', { feature: NAME });

registerAgentCommand('squadron', (a) => {
  if (!feat) return 'error: the dreadnought feature is off';
  if (a[0] === 'clear') return `squadron: ${feat.sq.clear()} AI warships removed`;
  if (a[0] === 'list' || a[0] === 'info') return feat.info();
  const n = Math.max(1, Math.min(6, Number(a.find((x) => /^\d+$/.test(x)) ?? 3)));
  const team = a.includes('friendly') ? 'friendly' : 'hostile';
  const types: ('dreadnought' | 'cruiser')[] = a.includes('cruisers') || a.includes('cruiser') ? ['cruiser'] : a.includes('dreadnoughts') || a.includes('battleships') ? ['dreadnought'] : ['dreadnought', 'cruiser', 'cruiser'];
  return feat.squadron(n, team, types);
}, 'squadron <n 1..6> [hostile|friendly] [cruisers|dreadnoughts|mixed] · squadron clear|list — an AI line of warships 4–12 km away that crosses your T and fights (hostile: you; friendly: the hostiles)', { feature: NAME });

registerAgentCommand('bombard', (a) => {
  if (!feat) return 'error: the dreadnought feature is off';
  const nums = a.filter((x) => /^\d+(\.\d+)?$/.test(x)).map(Number);
  const rest = a.filter((x) => !/^\d+(\.\d+)?$/.test(x) && x !== 'min' && x !== 'minutes');
  return feat.bombard(rest, nums[0] ?? DN.bombardS / 60);
}, 'bombard [town / place words] [minutes, default 3] — an AI dreadnought appears ≥ 12 km offshore and walks salvos across the town every 20 s', { feature: NAME });

registerAgentCommand('dreadnought', (a, _raw, ctx) => {
  if (!feat) return 'error: the dreadnought feature is off';
  const s = feat.core.ships;
  if (!s) return 'error: the ships feature is off';
  const v = a[0] ?? 'board';
  const type = a.includes('cruiser') || a.includes('corsair') ? 'cruiser' : 'dreadnought';
  if (v === 'spawn') {
    const p = ctx.control.handoff().position;
    const yaw = ctx.control.handoff().yaw;
    const d = SHIP_SPECS[type].L * 1.6 + 200;
    _v.set(p.x + Math.sin(yaw) * d, 0, p.z + Math.cos(yaw) * d);
    const info = s.spawn(type, { position: _v, yaw: yaw + Math.PI / 2, speedKn: 0 });
    if (!info) return `error: ${s.lastError || 'no water here: teleport to a sea'}`;
    return `⚔️ ${SHIP_SPECS[type].name} #${info.id} at anchor ${Math.round(d)} m ahead, broadside to you · "dreadnought board" takes her helm`;
  }
  if (v === 'board') {
    if (ctx.game.mode === 'car' && s.boardFrom('car')) return 'at the helm';
    if (ctx.game.mode === 'foot' && s.boardFrom('foot')) return 'at the helm';
    return ctx.commands.run(`ship ${type}`);
  }
  if (v === 'info') return feat.info();
  return 'error: dreadnought [spawn|board|info] [cruiser]';
}, 'dreadnought [spawn|board|info] [cruiser] — spawn: a Tempest (or Corsair) at anchor ahead; board: take the helm of the nearest one (none near: a new one on the nearest sea)', { feature: NAME, aliases: ['tempest'] });

registerAgentCommand('dread', (a, _raw, ctx) => {
  if (!feat) return 'error: the dreadnought feature is off';
  const c = feat.core;
  const v = a[0];
  if (v === 'cam') {
    const k = a[1] ?? 'shell';
    if (k === 'turret') return feat.turretCam.active ? 'turret cam on' : feat.turretCam.toggle() ? 'turret cam on' : 'error: take the helm of a warship first';
    if (k === 'wide') return feat.wideCam.start() ? 'wide shot (12 s)' : 'error: take the helm of a warship first';
    if (k === 'off') {
      feat.shellCam.stop();
      if (feat.turretCam.active) feat.turretCam.toggle();
      DN.shellCam = false;
      return 'dread cams off (shell cam no longer rides broadsides; "dread cam shell" turns it back on)';
    }
    DN.shellCam = true;
    // ride the lead shell in the air now, else the next broadside's
    const S = c.shells;
    let best = -1;
    for (let i = 0; i < S.n; i++) {
      const o = i * 16;
      if (S.S[o + 7] > 1) continue;
      if (best < 0 || S.S[o + 6] < S.S[best * 16 + 6]) best = i;
    }
    if (best >= 0) {
      const o = best * 16;
      S.velOf(best, _d);
      S.posOf(best, _p);
      const left = Math.max(2, S.tofOf(best) - S.timeOf(best));
      // a straight-line guess of the impact (the wide shot frames it)
      _v.copy(_p).addScaledVector(_d, left * 0.8).setY(0);
      feat.shellCam.start(S.S[o + 10], _v, left, _p.clone().addScaledVector(_d, -50));
      return `shell cam: riding a round, ${Math.round(left)} s to impact`;
    }
    return 'shell cam armed: it rides the lead round of the next broadside';
  }
  if (v === 'magazine' || v === 'mag') {
    const id = (a[1] ?? '').replace(/^#/, '');
    const w = id ? c.war(id) : c.list.find((x) => x.team === 'hostile') ?? null;
    if (!w) return `error: no warship ${id ? `#${id}` : '(hostile)'} near (only real ones, within a few km of the camera, have magazines)`;
    if (a.includes('now')) return c.detonateNow(w, a[2]) ? `💥 #${w.id}'s magazine goes in ${DN.magDelay} s` : 'error: no main turret left';
    w.magForce = true;
    return `#${w.id} ${SHIP_SPECS[w.type].name}: the next penetrating hit detonates a magazine ("dread magazine ${w.id} now" = at once)`;
  }
  if (v === 'target') {
    const w = c.mine;
    return w ? c.nextTarget(w) : 'error: take the helm of a warship first';
  }
  if (v === 'info' || !v) return feat.info();
  void ctx;
  return 'error: dread cam shell|turret|wide|off · dread magazine <ship id> [now] · dread target · dread info';
}, 'dread cam shell|turret|wide|off · dread magazine <ship id> [now] (force the next hit on her — or now — to blow a magazine) · dread target (next target, like V) · dread info', { feature: NAME });

const BATTLE = 'teleport dreadnought.battleline; wait 3; ship dreadnought; wait 3; squadron 4 hostile mixed';
registerAgentCommand('battleline', (_a, _raw, ctx) => ctx.commands.run(BATTLE), 'battleline — you at the helm of a Tempest on the battle-line sea, four hostile warships (2 battleships, 2 cruisers) crossing your T 10 km out', { feature: NAME });

registerAgentState(NAME, () => {
  const c = feat?.core;
  if (!c) return null;
  return {
    ships: c.list.length,
    shells: c.shells.fired,
    shellsLive: c.shells.n,
    salvos: c.salvos,
    lastSalvo: { t: +c.lastSalvo.t.toFixed(1), impactIn: +Math.max(0, c.lastSalvo.impactIn - (c.clock - c.lastSalvo.t)).toFixed(1) },
    magazines: c.magazines,
    bombarding: feat!.sq.bombarding,
  };
});

// ─────────────────────────────── god menu, spawn, places ───────────────────────────────

const handleOf = (id: string): SpawnHandle => ({
  get alive() {
    return !!feat?.core.ships?.rec(id);
  },
  get position() {
    const r = feat?.core.ships?.rec(id);
    return r?.rail ? r.rail.visual.root.position : null;
  },
  despawn() {
    feat?.core.ships?.despawn(id);
  },
});

registerSpawnable({
  id: `${NAME}.cruisers`, name: 'Corsair cruiser squadron (3, hostile)', icon: '🗡️', group: 'Ships', feature: NAME, cost: { bodies: 3, draws: 9 }, footprint: 400,
  spawn(at, ctx) {
    if (!feat) return null;
    const off = ctx.origin.offset;
    const rep = feat.sq.spawn(3, 'hostile', ['cruiser'], { ax: at.position.x + off.x, az: at.position.z + off.z, dists: [2500, 4000, 6000, 9000] });
    const m = /#(\d+)/.exec(rep);
    if (!m) {
      ctx.events.emit('toast', { text: rep.replace(/^error: /, '✗ ') });
      return null;
    }
    return handleOf(m[1]);
  },
});

registerSpawnable({
  id: `${NAME}.battleline`, name: 'Battle line (you vs 4)', icon: '⚔️', group: 'Ships', feature: NAME, cost: { bodies: 5, draws: 16 }, footprint: 600,
  spawn(_at, ctx) {
    void ctx.commands.run('ship dreadnought; wait 3; squadron 4 hostile mixed');
    return { alive: true, position: null, despawn: () => void feat?.sq.clear() };
  },
});

registerGodItem({ id: `${NAME}.bombard`, tab: 'chaos', section: 'Chaos', label: 'Naval bombardment of this city', icon: '☠️', feature: NAME, kind: 'button', onPress: () => feat && feat.ctx_toast(feat.bombard()), command: 'bombard' });
registerGodItem({ id: `${NAME}.squadron`, tab: 'world', section: 'Ships', label: 'Enemy squadron (3 warships)', icon: '⚔️', feature: NAME, kind: 'button', onPress: () => feat && feat.ctx_toast(feat.squadron(3)), command: 'squadron 3 hostile' });
registerGodItem({ id: `${NAME}.battle`, tab: 'world', section: 'Ships', label: 'Battle line: you vs 4', icon: '🎖️', feature: NAME, kind: 'button', onPress: () => void feat?.runCmd(BATTLE), command: 'battleline' });
registerGodItem({ id: `${NAME}.clear`, tab: 'world', section: 'Ships', label: 'Clear the AI warships', icon: '🧹', feature: NAME, kind: 'button', onPress: () => feat && feat.ctx_toast(`${feat.sq.clear()} warships removed`), command: 'squadron clear' });

// the battle-line sea: the nearest open water ≥ 4 km across from the world centre (ABSOLUTE, fixed per seed)
let battleSea: { ax: number; az: number; yaw: number } | null | undefined;
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!feat) return [];
  if (battleSea === undefined) {
    try {
      battleSea = feat.sq.findSea(0, 0, [6000, 9000, 12000, 16000, 22000, 30000], 6, 20);
    } catch {
      battleSea = null;
    }
  }
  if (!battleSea) return [];
  void ctx;
  return [{
    id: `${NAME}.battleline`, name: 'Battle line', icon: '⚔️', category: 'site', feature: NAME, ax: battleSea.ax, az: battleSea.az,
    blurb: 'open sea for a gun duel: "battleline" puts you at a Tempest\'s helm with four enemies crossing your T',
    arrive: { agl: 60, heading: Math.round(((((battleSea.yaw * 180) / Math.PI) % 360) + 360) % 360) },
  }];
}, { feature: NAME }));

registerCodex({
  id: 'T7-N01',
  title: 'Dreadnought',
  pitch: 'Nine 40 cm guns, 34 km of range and a magazine that can blow her in half. The Tempest is a 270 m battleship: turn her side to a coast and fire a broadside, nine shells leave in one rippling roar, the hull heels away from the recoil and slides sideways, and up to a minute later nine water columns or nine city blocks go up at once. The SHELL CAM rides the lead round over the horizon. Enemy Corsair cruisers and Tempests steam in to cross your T: straddles, near misses walking closer, and a hit near a turret that sends the magazine up in a 400 m fireball and breaks the ship in two. Turn the flak on a passing jumbo, ram a cruise liner in half at 32 knots, or call the FULL FLEET SALVO: every friendly ship fires at one map pin and 45 shells arrive in the same second.',
  category: 'Vehicles',
  feature: NAME,
  controls: {
    pc: 'F board (or Become ship.dreadnought) · W/S telegraph, A/D rudder, Shift OVERDRIVE · LMB / J fire the battery · hold RMB / I = range finder (mouse walks the mark, wheel / [ ] zoom 2×–16×, release = FIRE) · wheel / [ ] batteries: main · secondaries · flak · star shells (Corsair: torpedoes) · G turret camera · V next target · B FULL FLEET SALVO at the crosshair',
    pad: 'FIRE (RB) fire · hold ALT (LB) = range finder, right stick walks the mark · WHEEL (D-pad ↓) batteries · L3 turret camera · B FULL FLEET SALVO · D-pad as SH02 (anchor / horn / scuttle)',
    phone: 'FIRE (big) · hold ALT and drag on the right half to walk the mark, release = fire · WEAPON chip cycles batteries · 💥 SALVO = full fleet salvo · ship stick / buttons as SH02',
  },
  actions: [`${NAME}.turretCam`, `${NAME}.target`, `${NAME}.fleet`, 'weapon.fire', 'weapon.alt'],
  tryIt: 'dreadnought board; wait 4; broadside nearest town',
});
