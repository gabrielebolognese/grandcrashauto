/**
 * P07 · MORE AIRCRAFT (T7). Four new plane types in src/plane (designs / template / CONFIG.planes.<type>, flown by the
 * normal PlaneSystem + FlightModel): the Packhorse C-7 freighter (`cargo`), the Gullwing S seaplane (`seaplane`), the
 * Leviathan flying boat (`flyingboat`) and the Thermal 3 glider (`glider`). This feature adds what is special about
 * them: the Packhorse's rear ramp + cargo drops (Cargo.ts), Become / Spawn entries, video-maker commands, the Codex
 * entry and gca.json().features.aircraft. See docs/part4/P07.md.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlayable, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { planePlayable } from '../../game/control/planePlayable';
import { SKY_SPEED } from '../../missiles/AirTraffic';
import { EXTRA_PLANE_TYPES, type ExtraPlaneTypeId } from '../../plane/types';
import { CargoBay } from './Cargo';
import { WaterFx } from './WaterFx';
import { Thermals } from './Thermals';
import type { AutopilotCmd, AutopilotFn, PlaneTypeId } from '../../plane/types';
import { ACFG, CARGO_KINDS, type CargoKind } from './config';
import { len2 } from '../../core/math';

const NAME = 'aircraft';

/** ctx.features.aircraft: the heli feature's `ramp` / `cargo` verbs hand over to the Packhorse while you fly it. */
export interface AircraftApi {
  readonly cargoFlying: boolean;
  /** `cargo …` words (kind / drop [n|all] / ramp open|close / info). Report text ("error: …"). */
  cargoCommand(args: string[], raw: string): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    aircraft: AircraftApi;
  }
}

const INFO: Record<ExtraPlaneTypeId, { name: string; icon: string; minAgl: number; cruise: number; blurb: string }> = {
  cargo: { name: 'Packhorse C-7 cargo plane', icon: '📦', minAgl: 250, cruise: 150, blurb: 'four turboprops, rear ramp: drop cars, crates, cows, barrels' },
  seaplane: { name: 'Gullwing S seaplane', icon: '🛩', minAgl: 120, cruise: 60, blurb: 'two floats: lands and takes off on any sea or lake' },
  flyingboat: { name: 'Leviathan flying boat', icon: '🛳', minAgl: 250, cruise: 140, blurb: '92 m gull wing, eight props, boat hull: lands on the giant seas' },
  glider: { name: 'Thermal 3 glider', icon: '🪁', minAgl: 300, cruise: 31, blurb: 'silent, 18 m wings: throttle back = airbrakes' },
};

class AircraftFeature implements FeatureSystem, AircraftApi {
  readonly name = NAME;
  readonly cargo: CargoBay;
  readonly water: WaterFx;
  readonly thermals: Thermals;
  /** The glider's thermal autopilot (`thermal circle`): on, the column it circles (ABSOLUTE x/z), climb log. */
  circling = false;
  private circleC = new THREE.Vector3();
  private circleR = 85;
  private circleFrom = 0;
  private circleT = 0;
  private readonly circleFn: AutopilotFn;

  constructor(private ctx: GameContext) {
    this.cargo = new CargoBay(ctx);
    this.water = new WaterFx(ctx);
    this.thermals = new Thermals(ctx);
    this.circleFn = (dt, pos, vel, out) => this.circleStep(dt, pos, vel, out);
    ctx.features.aircraft = this;
  }

  init(): void {
    this.cargo.init();
    this.thermals.init();
    // the glider rides thermals + ridge lift (PlaneSystem moves the air mass up; assists unaffected)
    const P = this.ctx.planes as unknown as { liftAt: ((x: number, y: number, z: number, t: PlaneTypeId) => number) | null };
    P.liftAt = (x, y, z, t) => (t === 'glider' ? this.thermals.liftAt(x, y, z) : 0);
  }

  private get ap(): { autopilot: AutopilotFn | null; pilotInput: number } {
    return this.ctx.planes as unknown as { autopilot: AutopilotFn | null; pilotInput: number };
  }

  /** Start / stop circling the nearest thermal (glider only). Report text. */
  circle(on: boolean): string {
    const P = this.ctx.planes;
    if (!on) {
      if (this.circling && this.ap.autopilot === this.circleFn) this.ap.autopilot = null;
      this.circling = false;
      return 'thermal autopilot off';
    }
    if (!(P.active && !P.crashed && P.currentType === 'glider')) return 'error: fly the glider first (fly glider agl 400)';
    const p = P.state.position;
    const n = this.thermals.nearest(p.x, p.z, this.circleC);
    if (!n) return 'error: no thermal within 3 km';
    const o = this.ctx.origin.offset;
    this.circleR = ACFG.thermals.circleR;
    this.circling = true;
    this.circleFrom = p.y;
    this.circleT = 0;
    this.ap.autopilot = this.circleFn;
    const d = Math.round(len2(this.circleC.x - o.x - p.x, this.circleC.z - o.z - p.z));
    return `🌀 circling the thermal ${d} m away (≈ ${n.w.toFixed(1)} m/s up to ${Math.round(n.top)} m) · move the stick to take over`;
  }

  /** Orbit law: head for the column, then bank on a circle of circleR around it (left or right, as you arrive). */
  private circleStep(dt: number, pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }, out: AutopilotCmd): boolean {
    const P = this.ctx.planes;
    if (!this.circling || P.currentType !== 'glider' || this.ap.pilotInput > 0.25) {
      this.circling = false;
      return false;
    }
    this.circleT += dt;
    const o = this.ctx.origin.offset;
    const rx = pos.x - (this.circleC.x - o.x), rz = pos.z - (this.circleC.z - o.z);
    const d = len2(rx, rz);
    const V = Math.max(15, len2(vel.x, vel.z));
    const R = this.circleR;
    const maxB = (ACFG.thermals.circleBankDeg * Math.PI) / 180;
    let bank: number;
    if (d > 3 * R) {
      // fly to the column: heading error → bank
      const brg = Math.atan2(-rx, -rz);
      const hdg = Math.atan2(vel.x, vel.z);
      let e = hdg - brg;
      e = Math.atan2(Math.sin(e), Math.cos(e));
      bank = Math.max(-maxB, Math.min(maxB, e * 1.4)); // e > 0: the target is to the right of the nose
    } else {
      const L = rz * vel.x - rx * vel.z; // > 0: circling left (counter-clockwise from above)
      const dir = L > 0 ? -1 : 1;
      const b0 = Math.atan((V * V) / (9.81 * R));
      bank = dir * Math.max(0.1, Math.min(maxB, b0 + 0.9 * ((d - R) / R)));
    }
    out.bank = bank;
    out.gamma = (-(1.5 + 2.6 * Math.min(1, Math.abs(bank) / 0.8)) * Math.PI) / 180;
    out.speed = 999; // = throttle 1: the glider's airbrakes stay in
    out.brake = 0;
    return true;
  }

  get cargoFlying(): boolean {
    return this.cargo.flying;
  }

  cargoCommand(a: string[], _raw: string): string {
    const C = this.cargo;
    const w = (a[0] ?? 'info').toLowerCase();
    const kind = KIND_WORDS[w];
    if (kind) {
      C.setKind(kind);
      return `${C.flying ? '' : '(fly cargo first) '}cargo: ${kind} · ${C.left[kind]}/${ACFG.cargo.caps[kind]} in the hold`;
    }
    if (w === 'info') {
      const live = C.dropped.filter((d) => d.live).length;
      return `Packhorse hold: ${CARGO_KINDS.map((k) => `${k} ${C.left[k]}/${ACFG.cargo.caps[k]}`).join(', ')} · loaded ${C.kind} · ramp ${Math.round(C.rampOpen * 100)} % · dropped ${C.stats.dropped} (${live} falling, ${C.dropped.length} in the world, hardest landing ${C.stats.hardest} m/s)`;
    }
    if (!C.flying) return 'error: fly the Packhorse first (fly cargo agl 500 over city)';
    if (w === 'ramp') {
      const o = a[1] !== 'close' && a[1] !== 'up';
      C.toggleRamp(o);
      return o ? 'ramp lowering (2 s) · cargo drop 1 | all' : 'ramp closing';
    }
    if (w === 'drop' || w === 'unload' || /^\d+$/.test(w)) {
      const n = w === 'drop' || w === 'unload' ? a[1] ?? '1' : w;
      const left = C.left[C.kind];
      const count = n === 'all' ? left : Math.max(1, Math.min(left, parseInt(n, 10) || 1));
      if (left <= 0) return `error: the hold is out of ${C.kind} (it reloads ${ACFG.cargo.reloadS} s after the last item)`;
      C.queued = count;
      if (C.rampWant < 1) C.toggleRamp(true);
      return `dropping ${count} ${C.kind} out of the ramp, one every ${ACFG.cargo.dropEveryS} s${C.rampOpen < 0.85 ? ' (once the ramp is down)' : ''}`;
    }
    return 'error: cargo cars|crates|cows|barrels · cargo drop [n|all] · cargo ramp open|close · cargo info';
  }

  update(dt: number): void {
    this.cargo.update(dt);
    this.water.update(dt);
    const P = this.ctx.planes;
    const glider = this.ctx.game.mode === 'plane' && P.active && !P.crashed && P.currentType === 'glider';
    this.thermals.active = glider;
    this.thermals.vario = glider ? P.state.verticalSpeed : 0;
    if (this.circling && !glider) this.circle(false);
    if (this.circling && this.circleT < 0.5) this.circleFrom = P.state.position.y;
    if (this.circling) this.thermals.stats.climbed = Math.round(P.state.position.y - this.circleFrom);
  }

  uiUpdate(realDt: number): void {
    const run = this.ctx.game.state === 'driving';
    if (!run) this.thermals.active = false; // paused / menus: no dust, no vario
    this.thermals.update(run ? realDt : 0);
  }

  /** `thermal go`: the glider 260 m up on the edge of the nearest thermal, heading round it, circling. */
  thermalGo(): string {
    const { ctx } = this;
    const P = ctx.planes;
    const cam = ctx.engine.camera.position;
    const from = P.active ? P.state.position : cam;
    const n = this.thermals.nearest(from.x, from.z, this.circleC);
    if (!n) return 'error: no thermal within 3 km';
    if (ctx.game.state !== 'driving') ctx.game.play();
    const o = ctx.origin.offset;
    const cx = this.circleC.x - o.x, cz = this.circleC.z - o.z;
    const R = ACFG.thermals.circleR;
    P.spawnAir?.('glider', cx + R, cz, 260, 0, 1, 31);
    return `${this.circle(true).startsWith('error') ? 'glider in the thermal' : '🌀 glider on the edge of a thermal, circling'} (≈ ${n.w.toFixed(1)} m/s, base ${Math.round(n.top - this.circleC.y)} m over the ground) · watch the climb: gca.json().features.aircraft.thermal`;
  }

  dispose(): void {
    this.cargo.dispose();
    this.water.dispose();
    this.thermals.dispose();
    const P = this.ctx.planes as unknown as { liftAt: unknown };
    P.liftAt = null;
    if (this.ctx.features.aircraft === this) delete this.ctx.features.aircraft;
  }
}

const KIND_WORDS: Record<string, CargoKind> = {
  cars: 'cars', car: 'cars', crates: 'crates', crate: 'crates', boxes: 'crates', cows: 'cows', cow: 'cows', cattle: 'cows', barrels: 'barrels', barrel: 'barrels',
};

let sys: AircraftFeature | null = null;
registerFeature({ name: NAME, ids: ['P07'], slot: 'postVehicle', order: 4, create: (ctx) => (sys = new AircraftFeature(ctx)) });

// ───────────────────────────── Become → Planes ─────────────────────────────
for (const t of EXTRA_PLANE_TYPES) {
  const I = INFO[t];
  registerPlayable({ id: `plane.${t}`, name: I.name, icon: I.icon, group: 'Planes', mode: 'plane', feature: NAME, air: true, minAgl: I.minAgl, cruise: I.cruise, get: (ctx) => planePlayable(ctx, t) });
  // Spawn → Aircraft: a pilotless one in the air (board it from the map / `board nearest`, shoot it down, ram it)
  registerSpawnable({
    id: `aircraft.${t}`, name: `${I.name} · nobody at the controls`, icon: I.icon, group: 'Aircraft', feature: NAME, cost: { bodies: 1, draws: 3 }, footprint: t === 'flyingboat' ? 60 : 30,
    spawn(at, ctx): SpawnHandle | null {
      const sky = ctx.skyTraffic;
      if (!sky) return null;
      let g = 0;
      try {
        const gg = ctx.world.groundHeightAt(at.position.x, at.position.z);
        g = Number.isFinite(gg) ? gg : 0;
      } catch {
        g = 0;
      }
      const pos = at.position.clone();
      pos.y = at.how === 'sky' ? Math.max(pos.y, g + 60) : Math.max(pos.y, g) + Math.max(150, I.minAgl * 0.6);
      const v = at.velocity && at.velocity.length() > 15 ? at.velocity.clone() : new THREE.Vector3(Math.sin(at.yaw) * SKY_SPEED[t] * 0.9, 0, Math.cos(at.yaw) * SKY_SPEED[t] * 0.9);
      const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.atan2(v.x, v.z), 0, 'YXZ'));
      const id = sky.adopt({ type: t, pos, quat, vel: v, pilotless: true });
      const out = new THREE.Vector3();
      return {
        get alive() {
          const p = sky.byId(id);
          return !!p && !p.down;
        },
        get position() {
          const p = sky.byId(id);
          return p ? out.copy(p.pos) : null;
        },
        despawn() {
          sky.remove(id);
        },
      };
    },
  });
}

// ───────────────────────────── video maker ─────────────────────────────
registerAgentCommand(
  'unload',
  (a) => {
    if (!sys) return 'error: the aircraft feature is off';
    return sys.cargoCommand(['drop', a[0] ?? 'all'], '');
  },
  'unload [n|all] · Packhorse: lower the ramp and push n items (default all) of the loaded cargo out, one every 0.5 s (= cargo drop n; `drop` is the neon bass drop)',
  { feature: NAME },
);

registerAgentCommand(
  'thermal',
  (a) => {
    if (!sys) return 'error: the aircraft feature is off';
    const w = a[0] ?? 'circle';
    if (w === 'off' || w === 'stop') return sys.circle(false);
    if (w === 'go' || w === 'here') return sys.thermalGo();
    if (w === 'info') {
      const T = sys.thermals.stats;
      return `thermal autopilot ${sys.circling ? 'ON' : 'off'} · strongest lift seen ${T.maxLift} m/s · climbed ${T.climbed} m this circle`;
    }
    return sys.circle(true);
  },
  'thermal [circle|go|off|info] · glider: circle the nearest thermal (autopilot, the stick takes over) · go = a glider 260 m up on the edge of the nearest one, circling · thermals: rising columns (dust swirls) by day, + ridge lift on windward slopes; the vario beeps faster as you climb',
  { feature: NAME, aliases: ['soar'] },
);

registerAgentState(NAME, (ctx) => {
  const C = sys?.cargo;
  if (!C) return null;
  const t = ctx.planes.currentType;
  const P = ctx.planes as unknown as { onWater?: boolean };
  return {
    flying: ctx.game.mode === 'plane' && ctx.planes.active ? t : null,
    thermal: sys ? { circling: sys.circling, lift: Math.round(((ctx.planes as unknown as { airLift?: number }).airLift ?? 0) * 10) / 10, vs: Math.round(ctx.planes.state.verticalSpeed * 10) / 10, alt: Math.round(ctx.planes.state.altitude), ...sys.thermals.stats } : null,
    water: { onWater: !!P.onWater, onGround: ctx.planes.state.onGround, kmh: Math.round(ctx.planes.state.groundSpeedKmh), agl: Math.round(ctx.planes.state.altitudeAgl * 10) / 10, ...(sys?.water.stats ?? {}) },
    cargo: {
      kind: C.kind,
      hold: { ...C.left },
      ramp: Math.round(C.rampOpen * 100) / 100,
      queued: C.queued,
      live: C.dropped.filter((d) => d.live).length,
      inWorld: C.dropped.length,
      ...C.stats,
    },
  };
});

registerCodex({
  id: 'P07', title: 'More aircraft', pitch: 'Cargo planes that drop cars, a burning airship, seaplanes, a flying boat, gliders.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Become → Planes: Packhorse C-7 · Gullwing S · Leviathan · Thermal 3 (or `fly cargo|seaplane|flyingboat|glider`). Plane controls (W/S pitch, A/D bank, Shift/Ctrl throttle). Packhorse: I / right mouse = rear ramp, J / left mouse = push the next item out (hold = one every 0.5 s), [ ] = cars / crates / cows / barrels. Glider: Ctrl (throttle back) = airbrakes.',
    pad: 'Plane controls · Packhorse: ALT = ramp, FIRE = drop (hold = dump), WHEEL tap = cargo kind',
    phone: 'Flight controls on the left · Packhorse: r1 RAMP, r2 DROP (long-press = dump the hold), r3 CARGO kind (or ALT / FIRE / the weapon chip)',
  },
  tryIt: 'fly cargo agl 500 over city speed 70; cargo cars; ramp open; wait 3; unload all; wait 4; cam orbit',
});
