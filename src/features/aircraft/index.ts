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
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { planePlayable } from '../../game/control/planePlayable';
import { SKY_SPEED } from '../../missiles/AirTraffic';
import { EXTRA_PLANE_TYPES, type ExtraPlaneTypeId } from '../../plane/types';
import { CargoBay } from './Cargo';
import { WaterFx } from './WaterFx';
import { Thermals } from './Thermals';
import { AirshipSystem } from './Airship';
import { ParagliderSystem } from './Paraglider';
import { LakeHoppers } from './LakeHoppers';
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

const INFO: Record<Exclude<ExtraPlaneTypeId, 'gyre'>, { name: string; icon: string; minAgl: number; cruise: number; blurb: string }> = {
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
  readonly airship: AirshipSystem;
  readonly para: ParagliderSystem;
  readonly lakes: LakeHoppers;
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
    this.airship = new AirshipSystem(ctx, ACFG.airship);
    this.para = new ParagliderSystem(ctx, ACFG.paraglider, this.thermals);
    this.lakes = new LakeHoppers(ctx);
    this.circleFn = (dt, pos, vel, out) => this.circleStep(dt, pos, vel, out);
    ctx.features.aircraft = this;
  }

  init(): void {
    this.cargo.init();
    this.thermals.init();
    this.airship.init();
    this.para.init();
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

  fixedUpdate(dt: number): void {
    this.airship.fixedUpdate(dt);
    this.para.fixedUpdate(dt);
  }

  postStep(): void {
    this.airship.postStep();
  }

  update(dt: number, alpha: number): void {
    this.airship.update(dt, alpha);
    this.cargo.update(dt);
    this.water.update(dt);
    this.lakes.update(dt);
    const P = this.ctx.planes;
    const glider = this.ctx.game.mode === 'plane' && P.active && !P.crashed && P.currentType === 'glider';
    const para = this.ctx.game.mode === 'paraglider' && this.para.active;
    this.thermals.active = glider || para;
    this.thermals.vario = glider ? P.state.verticalSpeed : 0;
    this.para.update(dt); // (sets the vario while it flies)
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
    this.airship.dispose();
    this.para.dispose();
    this.lakes.dispose();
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

// the airship / paraglider cameras run after the rig (postCamera, before the director composes on top)
registerFeature({
  name: 'aircraftcam',
  slot: 'postCamera',
  order: -2,
  create: (ctx) => ({
    name: 'aircraftcam',
    init() {},
    update() {
      sys?.airship.camera(ctx.engine.realDt);
      sys?.para.camera(ctx.engine.realDt);
    },
  }),
});

// ───────────────────────────── the Marigold airship ─────────────────────────────
registerPlayable({
  id: 'aircraft.airship', name: 'Marigold airship', icon: '🎈', group: 'Other', mode: 'airship', feature: NAME, air: true, minAgl: 150, cruise: 22,
  get: () => {
    if (!sys) throw new Error('the aircraft feature is off');
    return sys.airship.playable();
  },
});
registerSpawnable({
  id: 'aircraft.airship', name: 'Marigold airship (floating, nobody aboard)', icon: '🎈', group: 'Aircraft', feature: NAME, cost: { bodies: 1, draws: 3 }, footprint: 70,
  spawn(at, ctx): SpawnHandle | null {
    const A = sys?.airship;
    if (!A) return null;
    const p = at.position.clone();
    const g = A.groundUnder(p);
    p.y = at.how === 'sky' ? Math.max(p.y, g + 60) : Math.max(p.y, g) + 180;
    const s = A.spawn(p, at.yaw, at.velocity ?? undefined);
    void ctx;
    return {
      get alive() {
        return !s.dead;
      },
      get position() {
        return s.dead ? null : s.root.position;
      },
      despawn: () => A.remove(s),
    };
  },
});

// ───────────────────────────── the paraglider ─────────────────────────────
registerPlayable({
  id: 'aircraft.paraglider', name: 'Paraglider', icon: '🪂', group: 'Other', mode: 'paraglider', feature: NAME, air: true, minAgl: 60, cruise: 10,
  get: () => {
    if (!sys) throw new Error('the aircraft feature is off');
    return sys.para.playable();
  },
});

// ───────────────────────────── Become → Planes ─────────────────────────────
for (const t of EXTRA_PLANE_TYPES) {
  if (t === 'gyre') continue; // T7-N06: the gunship is its own playable (mode 'gyre', src/features/gyre)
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
  'airship',
  (a, _raw, ctx) => {
    const A = sys?.airship;
    if (!A) return 'error: the aircraft feature is off';
    const w = a[0] ?? '';
    const ship = () => A.player ?? A.ships[A.ships.length - 1] ?? null;
    if (w === 'info') return A.info();
    if (w === 'clear') {
      A.clear();
      return `pilotless airships removed${ACFG.airship.ambient ? ' (sky traffic brings a new one within seconds: airship off keeps it away)' : ''}`;
    }
    if (w === 'off') {
      const n = A.setAmbient(false);
      return `ambient airship off${n ? ' (removed the one in the sky)' : ''}: none drifts in until "airship on"; airships you fly or spawn still work`;
    }
    if (w === 'on') {
      A.setAmbient(true);
      return 'ambient airship on: one may drift into view 2–3.5 km away';
    }
    if (w === 'damage' || w === 'burn' || w === 'hit') {
      const s = ship();
      if (!s) return 'error: no airship (airship agl 300 over city)';
      const m = /^cell(\d)$/.exec(a[1] ?? '');
      const i = m ? parseInt(m[1], 10) : 3;
      if (i < 0 || i > 7) return 'error: cells are cell0 (tail) … cell7 (nose)';
      if (w === 'burn') {
        s.ignite(i);
        return `🔥 cell${i} ignited · the fire spreads a cell every ${ACFG.airship.spreadS} s both ways`;
      }
      const amt = Math.max(0, parseFloat(a[2] ?? '100') || 100);
      const hot = /fire|hot|burn|incendiary|explosion|electric|lightning/.test(a[3] ?? '');
      s.hurt(i, amt, hot);
      return `cell${i} −${amt}${hot ? ' HOT: it ignites, the fire spreads' : s.hp[i] <= 0 ? ' · holed, deflating' : ''} · ${A.info()}`;
    }
    if (w === 'throttle') {
      const s = A.player;
      if (!s) return 'error: fly the airship first';
      s.throttle = Math.max(0, Math.min(1, parseFloat(a[1] ?? '0.6') || 0));
      return `throttle ${Math.round(s.throttle * 100)} %`;
    }
    // airship [agl N] [over city|sea|here] [at x z] [heading deg]: become it there
    const get = (k: string) => {
      const i2 = a.indexOf(k);
      return i2 >= 0 ? a.slice(i2 + 1, i2 + 3) : null;
    };
    const agl = parseFloat(get('agl')?.[0] ?? '') || 300;
    const over = get('over')?.[0] ?? 'here';
    const at = get('at');
    const o = ctx.origin.offset;
    const pos = new THREE.Vector3();
    if (at && Number.isFinite(parseFloat(at[0])) && Number.isFinite(parseFloat(at[1]))) pos.set(parseFloat(at[0]) - o.x, 0, parseFloat(at[1]) - o.z);
    else if (over === 'city' || over === 'downtown') pos.set(-o.x, 0, -o.z);
    else if (over === 'sea' || over === 'ocean') pos.set(600 - o.x, 0, 900 - o.z);
    else pos.copy(ctx.control.handoff().position);
    const hd = parseFloat(get('heading')?.[0] ?? '');
    const yaw = Number.isFinite(hd) ? Math.PI - (hd * Math.PI) / 180 : ctx.control.handoff().yaw;
    pos.y = A.groundUnder(pos) + Math.max(60, agl);
    if (ctx.game.state !== 'driving') ctx.game.play();
    void ctx.control.become('aircraft.airship', { agl }).then(() => {
      const s = A.player;
      if (!s?.body) return;
      s.body.setTranslation(pos, true);
      s.body.setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), true);
      s.body.setLinvel({ x: Math.sin(yaw) * 12, y: 0, z: Math.cos(yaw) * 12 }, true);
      s.interp.reset(s.body);
      A.cam.snap();
    });
    return `🎈 Marigold airship ${Math.round(agl)} m over ${at ? `${at[0]} ${at[1]}` : over} · damage cell3 200 fire = set it alight (airship burn cellN) · airship info`;
  },
  'airship [agl N] [over city|sea|here] [at x z] [heading deg] · become the Marigold (120 m, 8 gas cells) there · airship damage cellN amount [fire] · airship burn [cellN] · airship throttle 0..1 · airship info · airship clear (remove pilotless ones, sky traffic brings a new one) · airship on|off = the ambient sky-traffic airship (off = none for the whole take)',
  { feature: NAME },
);

registerGodItem({
  id: 'aircraft.noAirship', tab: 'world', section: 'Filming', label: 'No ambient airship', icon: '🎈', feature: NAME, kind: 'toggle',
  command: 'airship off', get: () => !ACFG.airship.ambient, set: (v) => void sys?.airship.setAmbient(!v),
});

registerAgentCommand(
  'paraglide',
  (a, _raw, ctx) => {
    if (!sys) return 'error: the aircraft feature is off';
    const o = ctx.origin.offset;
    const at = a[0] === 'at' && Number.isFinite(parseFloat(a[1])) && Number.isFinite(parseFloat(a[2])) ? [parseFloat(a[1]) - o.x, parseFloat(a[2]) - o.z] : null;
    const aglI = a.indexOf('agl');
    const agl = aglI >= 0 ? parseFloat(a[aglI + 1]) || 150 : 150;
    if (ctx.game.state !== 'driving') ctx.game.play();
    void ctx.control.become('aircraft.paraglider', { agl }).then(() => {
      const S = sys?.para;
      if (!S || !S.active) return;
      if (at) {
        S.pos.set(at[0], 0, at[1]);
      }
      try {
        S.pos.y = Math.max(S.pos.y, ctx.world.groundHeightAt(S.pos.x, S.pos.z) + agl);
      } catch {
        /* ground */
      }
      S.cam.snap();
    });
    return `🪂 paraglider ${Math.round(agl)} m up${at ? ` at ${a[1]} ${a[2]}` : ''} · A/D brake a side, S both brakes, W speed bar, Space flare · steer into the dust columns (thermals) to climb`;
  },
  'paraglide [at x z] [agl N] · become the paraglider (11 m canopy, sink 1.1 m/s, 35 km/h) there, it rides thermals and ridge lift; on foot at a cliff edge the 🪂 PARAGLIDE button launches you off it',
  { feature: NAME, aliases: ['paraglider'] },
);

registerAgentCommand(
  'seaplanes',
  (a) => {
    const H = sys?.lakes;
    if (!H) return 'error: the aircraft feature is off';
    const w = a[0] ?? 'info';
    if (w === 'here' || w === 'land' || w === 'spawn') return H.here();
    if (w === 'off') {
      ACFG.lakePlanes.on = false;
      H.clear();
      return 'lake seaplanes off';
    }
    if (w === 'on') {
      ACFG.lakePlanes.on = true;
      return 'lake seaplanes on (they appear at lakes ≥ 330 m across within 5 km of you, sky traffic density > 0)';
    }
    if (w === 'clear') {
      H.clear();
      return 'lake seaplanes removed (new ones come in a few seconds)';
    }
    return H.info();
  },
  'seaplanes [info|here|on|off|clear] · Gullwing seaplanes hopping between the lakes (AI sky traffic: circuit, 4° final, touchdown with spray, roll-out, turn round, idle, take-off run, on to the next lake) · here = one on a 1.6 km final to the nearest lake now (reports the lake centre to teleport next to) · they are real sky planes: shoot / ram / board them (board <id>)',
  { feature: NAME, aliases: ['lakeplanes'] },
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
    ambientAirship: ACFG.airship.ambient,
    airship: sys && sys.airship.ships.length ? (() => {
      const A = sys.airship;
      const s = A.player ?? A.ships[A.ships.length - 1];
      return { flying: !!A.player, agl: Math.round(s.agl), kmh: Math.round(s.speed * 3.6), gas: Math.round(s.gasFrac * 100) / 100, burning: [...s.burnT].filter((b) => b >= 0).length, skinLeft: [...s.skin].filter((k) => k > 0).length, crashed: s.crashed, ...A.stats };
    })() : null,
    paraglider: sys && sys.para.active ? { agl: Math.round(sys.para.agl), kmh: Math.round(sys.para.V * 3.6), vs: Math.round(sys.para.vs * 10) / 10, lift: Math.round(sys.para.lift * 10) / 10, ...sys.para.stats } : sys ? { active: false, ...sys.para.stats } : null,
    thermal: sys ? { circling: sys.circling, lift: Math.round(((ctx.planes as unknown as { airLift?: number }).airLift ?? 0) * 10) / 10, vs: Math.round(ctx.planes.state.verticalSpeed * 10) / 10, alt: Math.round(ctx.planes.state.altitude), ...sys.thermals.stats } : null,
    lakePlanes: sys ? sys.lakes.state() : null,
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
    pc: 'Become → Planes: Packhorse C-7 · Gullwing S · Leviathan · Thermal 3 (or `fly cargo|seaplane|flyingboat|glider`). Plane controls (W/S pitch, A/D bank, Shift/Ctrl throttle). Packhorse: I / right mouse = rear ramp, J / left mouse = push the next item out (hold = one every 0.5 s), [ ] = cars / crates / cows / barrels. Seaplane / Leviathan: land on any sea or lake (< 4 m/s sink), A/D steer on the water. Glider: Ctrl (throttle back) = airbrakes, circle in the dust columns to climb. Become → Other → Marigold airship: W/S elevator, A/D rudder, Space ballast (up), Ctrl vent (down), Shift full speed, Q/E throttle, C = gondola view (inside, behind the helm), J / left mouse = door gun (aimed where you look), X = set it alight. Gullwing seaplanes hop between the lakes on their own (`seaplanes here`). No airship in your shot: Tab → World → Filming → No ambient airship (`airship off`). Become → Other → Paraglider (or the 🪂 PARAGLIDE button on foot at a cliff edge): A/D brake one side to turn, S both brakes, W speed bar, Space flare.',
    pad: 'Plane controls · Packhorse: ALT = ramp, FIRE = drop (hold = dump), WHEEL tap = cargo kind · Airship: left stick = elevator / rudder, UP / DOWN = ballast / vent, BOOST = full speed, CAM = gondola view, FIRE = door gun · Paraglider: left stick = brakes / speed bar, UP = flare',
    phone: 'Flight controls on the left · Packhorse: r1 RAMP, r2 DROP (long-press = dump the hold), r3 CARGO kind (or ALT / FIRE / the weapon chip) · Airship: move stick, r1 ▲ UP (ballast), r2 ▼ DOWN (vent), r3 ⏩ SPEED, CAM = gondola view, FIRE = door gun · Paraglider: move stick, r1 🪂 FLARE; on foot at a drop the 🪂 PARAGLIDE button',
  },
  tryIt: 'fly cargo agl 500 over city speed 70; cargo cars; ramp open; wait 3; unload all; wait 4; cam orbit',
});
