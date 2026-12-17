/**
 * B10-b · Drivable airboats (feature `airboat`, slot postCamera: it drives the camera while you are at the stick).
 * Every bayou village's jetties have airboats tied up (src/features/biome-swamp/village.ts): walk or drive up to one
 * and press F (car) / the 🛶 context button (car, foot, phone) to take it. Also Become → Ships → Bayou airboat
 * anywhere (it runs on water AND on mud / grass), `airboat go` (the nearest village's jetty), `airboat here`.
 * The physics, model, camera and driver live in Airboat.ts. TODO(SH01/SH02): T7's ship system has no airboat type;
 * this is a self-contained playable (mode 'airboat').
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable } from '../../game/registry';
import { swampDepth } from '../biome-swamp/sites';
import type { BayouVillage } from '../biome-swamp/village';
import { Airboat } from './Airboat';
import { AIRBOAT } from './config';

declare module '../../core/events' {
  interface GameEvents {
    /** B10-b: you took / left an airboat, or it blew up (LOCAL position). */
    'airboat.board': { position: THREE.Vector3 };
    'airboat.exit': { position: THREE.Vector3 };
    'airboat.wreck': { position: THREE.Vector3 };
  }
}

const NAME = 'airboat';
const _p = new THREE.Vector3();
const _f = new THREE.Vector3();

interface Candidate {
  kind: 'loose' | 'jetty';
  village?: BayouVillage;
  k?: number;
  d: number;
}

export class AirboatSystem implements FeatureSystem {
  readonly name = NAME;
  readonly boat: Airboat;
  cand: Candidate | null = null;
  private scanT = 0;
  private farT = 0;
  private readonly unsub: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.boat = new Airboat(ctx);
    this.boat.jettySpot = (from) => this.jettySpot(from);
    // phone: BOOST + EXIT in the right column (the move stick is core's for this mode)
    ctx.ui.addButton({ id: 'airboat.boost', slot: 'r1', label: 'FULL', icon: '💨', modes: ['airboat'], touchOnly: true, onHold: (on) => (this.boat.boostHeld = on) });
    ctx.ui.addButton({ id: 'airboat.exit', slot: 'r2', label: 'STEP OFF', icon: '🚶', modes: ['airboat'], touchOnly: true, onPress: () => this.boat.interact() });
    // car / foot next to a parked airboat: take it (PC: F in a car through the carInteract chain)
    ctx.ui.addButton({
      id: 'airboat.board',
      slot: 'context',
      label: 'Take the airboat',
      icon: '🛶',
      modes: ['car', 'foot'],
      priority: 2,
      visible: () => !!this.cand,
      onPress: () => {
        const r = this.board();
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 1800 });
      },
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.boat.init();
    const prev = ctx.carInteract;
    ctx.carInteract = () => (this.cand ? !this.board().startsWith('error') : false) || (prev ? prev() : false);
    ctx.ui.setModeCard('airboat', () => {
      const b = this.boat;
      if (!b.active) return null;
      return { big: String(Math.round(b.speed * 3.6)), unit: 'km/h', line: b.wrecked ? '💥 WRECKED · R' : b.wet ? '🛶 on the water' : b.grounded ? '🟫 skating the mud' : '🪂 airborne', meter: Math.min(1, Math.abs(b.throttle)) };
    });
    this.unsub.push(ctx.events.on('originShift', (e) => this.boat.originShift(e.delta.x, e.delta.z)));
  }

  private swampSites() {
    return this.ctx.features.swamp?.sites ?? null;
  }

  private village(key: string): BayouVillage | null {
    const s = this.swampSites()?.get(key);
    return s && s.kind === 'village' ? (s as BayouVillage) : null;
  }

  /** ABSOLUTE spot of a jetty's airboat (reset target). */
  private jettySpot(from: { village: string; k: number } | null): { ax: number; az: number; yaw: number } | null {
    if (!from) return null;
    const v = this.village(from.village);
    if (!v) return null;
    const yaw = v.airboatPose(from.k, _p, true);
    if (yaw === null) return null;
    const o = this.ctx.origin.offset;
    return { ax: _p.x + o.x, az: _p.z + o.z, yaw };
  }

  /** The boat goes back to its jetty (or nowhere) and the loose body is removed. */
  giveBack(): void {
    const b = this.boat;
    if (b.from) this.village(b.from.village)?.takeAirboat(b.from.k, false);
    b.from = null;
    b.removeBody();
  }

  /** Nearest boardable airboat to the player (every 0.2 s while in a car / on foot). */
  private scan(): void {
    const ctx = this.ctx;
    this.cand = null;
    const mode = String(ctx.control?.active?.mode ?? ctx.game.mode);
    if (mode !== 'car' && mode !== 'foot') return;
    if (ctx.game.state !== 'driving') return;
    const f = ctx.control?.active?.focus ?? (ctx.vehicle.active ? ctx.vehicle.state.position : null);
    if (!f) return;
    _f.copy(f);
    const R = AIRBOAT.boardReach;
    let best: Candidate | null = null;
    const b = this.boat;
    if (b.exists && !b.active) {
      const d = _f.distanceTo(b.center);
      if (d < R) best = { kind: 'loose', d };
    }
    const sites = this.swampSites();
    if (sites && ctx.features.swamp?.near) {
      sites.forEachBuilt((s) => {
        if (s.kind !== 'village') return;
        const v = s as BayouVillage;
        for (let k = 0; k < v.airboats.length; k++) {
          if (v.airboatPose(k, _p) === null) continue;
          const d = _f.distanceTo(_p);
          if (d < R && (!best || d < best.d)) best = { kind: 'jetty', village: v, k, d };
        }
      });
    }
    this.cand = best;
  }

  /** Take the nearest airboat (or a named candidate). */
  board(c: Candidate | null = this.cand): string {
    const ctx = this.ctx;
    const b = this.boat;
    if (!c) return 'error: no airboat within reach (village go: the jetties have them · or airboat here)';
    if (c.kind === 'loose') {
      if (!b.exists) return 'error: that airboat is gone';
      b.reuse = true;
    } else {
      const v = c.village!;
      const k = c.k!;
      const yaw = v.airboatPose(k, _p);
      if (yaw === null) return 'error: that airboat is gone';
      if (b.exists && !b.active) this.giveBack();
      const o = ctx.origin.offset;
      b.pending = { ax: _p.x + o.x, az: _p.z + o.z, yaw, from: { village: v.key, k } };
      v.takeAirboat(k, true);
    }
    this.cand = null;
    void ctx.control.become(b.id);
    return `🛶 you take the airboat${c.kind === 'jetty' ? ` from the jetty of ${c.village!.name}` : ''}: W full fan, A / D rudders, Shift full noise, F step off`;
  }

  update(dt: number, alpha: number): void {
    // physics-adjacent bookkeeping happens in fixedUpdate; here: candidates + far cleanup
    if ((this.scanT -= dt) <= 0) {
      this.scanT = 0.2;
      this.scan();
    }
    if ((this.farT -= dt) <= 0) {
      this.farT = 0.5;
      const b = this.boat;
      if (b.exists && !b.active) {
        const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
        if (f.distanceTo(b.center) > AIRBOAT.despawn) this.giveBack();
      }
    }
    this.boat.update(dt, alpha);
  }

  fixedUpdate(dt: number): void {
    this.boat.fixedUpdate(dt);
  }

  postStep(): void {
    this.boat.postStep();
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.boat.dispose();
  }
}

let sys: AirboatSystem | null = null;
let ctxRef: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['B10-b'],
  slot: 'postCamera',
  create: (ctx) => {
    ctxRef = ctx;
    return (sys = new AirboatSystem(ctx));
  },
});

declare module '../../game/features' {
  interface FeatureMap {
    airboat: AirboatSystem;
  }
}

registerPlayable({
  id: 'swamp.airboat',
  name: 'Bayou airboat',
  icon: '🛶',
  group: 'Ships',
  mode: 'airboat',
  feature: NAME,
  get: () => sys!.boat,
});

/** ABSOLUTE water spot in front of the nearest bayou village (for `airboat go`). */
function villageWater(ctx: GameContext): { ax: number; az: number; yaw: number; name: string } | null {
  const S = ctx.features.swamp;
  const ref = S?.findSite('village');
  const v = ref?.village;
  if (!v) return null;
  const fx = Math.sin(v.yaw);
  const fz = Math.cos(v.yaw);
  for (let d = 28; d <= 90; d += 6) {
    const x = v.x + fx * d;
    const z = v.z + fz * d;
    if (swampDepth(x, z) > 0.45) return { ax: x, az: z, yaw: v.yaw + Math.PI / 2, name: v.name };
  }
  return { ax: v.x + fx * 40, az: v.z + fz * 40, yaw: v.yaw + Math.PI / 2, name: v.name };
}

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the airboat module is not running';
    const b = S.boat;
    const sub = (args[0] ?? 'go').toLowerCase();
    const o = ctx.origin.offset;
    if (sub === 'info' || sub === 'status') {
      const st = b.stats();
      return `🛶 airboat: ${st.exists ? (st.driving ? 'you are driving it' : 'parked') : 'none out'}${st.exists ? ` · ${st.kmh} km/h on ${st.on}` : ''} · top ${st.topKmh} km/h · hits ${st.hits} · wrecks ${st.wrecks} · people blown away ${st.washed} · ${st.km} km driven${S.cand ? ' · one within reach (airboat board)' : ''}`;
    }
    if (sub === 'board' || sub === 'take') return S.board();
    if (sub === 'wreck' || sub === 'explode' || sub === 'blow') {
      if (!b.exists) return 'error: no airboat out';
      b.explode();
      return '💥 the airboat\'s fuel goes up: the hull is thrown into the air, fuel burns on the water (and the swamp gas under it can catch)';
    }
    if (sub === 'off' || sub === 'exit' || sub === 'leave') {
      if (!b.active) return 'error: you are not driving an airboat';
      b.interact();
      return '🚶 you step off onto the deck (F / airboat board to get back on)';
    }
    if (sub === 'here') {
      const f = ctx.control.handoff();
      b.pending = { ax: f.position.x + o.x, az: f.position.z + o.z, yaw: f.yaw, from: null };
      if (b.exists && !b.active) S.giveBack();
      void ctx.control.become(b.id);
      return '🛶 an airboat under you, right here (it runs on water, mud and grass): W fan, A / D rudders, Shift full noise';
    }
    if (sub === 'go') {
      const w = villageWater(ctx);
      if (!w) return 'error: no bayou village found (the swamp is ring 1, north-east: biome go swamp)';
      const cur = String(ctx.control?.active?.mode ?? ctx.game.mode);
      if (cur === 'plane' || cur === 'ship' || cur === 'heli') ctx.commands.exec('become car');
      const t = ctx.commands.exec(`teleport at ${w.ax.toFixed(1)} ${w.az.toFixed(1)} agl 1 heading ${Math.round((((Math.atan2(Math.sin(w.yaw), -Math.cos(w.yaw)) * 180) / Math.PI) + 360) % 360)}`);
      if (b.exists && !b.active) S.giveBack();
      b.pending = { ax: w.ax, az: w.az, yaw: w.yaw, from: null };
      void ctx.control.become(b.id);
      return `${t}\n🛶 an airboat on the bayou in front of ${w.name}: W full fan, A / D rudders, Shift full noise · the jetties have more (F beside one)`;
    }
    return 'usage: airboat [go|here|board|exit|wreck|info]';
  },
  'airboat [go|here|board|exit|wreck|info] · B10-b the swamp airboat: a flat hull pushed by a caged aircraft fan, steered by its rudders in the wash; it skims the water at ~95 km/h (Shift: ~120), slides over mud and grass between the bayous, rams cypresses down, bowls people over and blows them off the jetties with its prop wash · go = teleport onto the bayou in front of the nearest bayou village and drive one · here = one under you, anywhere · board = take the nearest parked airboat (village jetties: F beside one, or the 🛶 button) · exit = step off onto the deck (it stays) · wreck = blow its fuel (a D01 explosion that can light the swamp gas) · info',
  { feature: NAME, aliases: ['airboats'] },
);

registerAgentState(NAME, () => (sys ? { ...sys.boat.stats(), reach: !!sys.cand } : { on: false }));

registerGodItem({
  id: 'swamp.airboat',
  tab: 'world',
  section: 'Swamp',
  label: 'Drive an airboat on the bayou',
  icon: '🛶',
  feature: NAME,
  kind: 'button',
  command: 'airboat go',
  onPress: () => {
    const ctx = ctxRef;
    if (!ctx) return;
    const out = ctx.commands.exec('airboat go');
    ctx.events.emit('toast', { text: out.split('\n').pop()!.slice(0, 120), ms: 2600 });
  },
});

registerCodex({
  id: 'B10-b',
  title: 'Airboats',
  pitch: 'A flat hull, a caged aircraft fan and a lot of noise: skim the bayous at 95 km/h, slide across the mud between them, flatten reeds, ram cypresses down and blow the village folk off their jetties with the prop wash. Every bayou village has a few tied up at its jetties.',
  category: 'Vehicles',
  feature: NAME,
  controls: {
    pc: 'Beside a jetty airboat: F (in a car) or click 🛶 Take the airboat. W fan · S a little reverse · A / D rudders (they work at a standstill with the fan running) · Shift full noise · mouse drag looks · F step off (the boat stays) · X blow its fuel · R back to the jetty.',
    pad: 'INTERACT beside a jetty airboat (in a car) · left stick: up = fan, sideways = rudders · BOOST full noise · right stick looks · INTERACT step off.',
    phone: 'Tap 🛶 Take the airboat beside a jetty · the move stick: up = fan, sideways = rudders · 💨 FULL (hold) · 🚶 STEP OFF.',
  },
  tryIt: 'time 19:30; airboat go; wait 2; gasflash',
});
