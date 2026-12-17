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
import { ACFG, CARGO_KINDS, type CargoKind } from './config';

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

  constructor(private ctx: GameContext) {
    this.cargo = new CargoBay(ctx);
    this.water = new WaterFx(ctx);
    ctx.features.aircraft = this;
  }

  init(): void {
    this.cargo.init();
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
  }

  dispose(): void {
    this.cargo.dispose();
    this.water.dispose();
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

registerAgentState(NAME, (ctx) => {
  const C = sys?.cargo;
  if (!C) return null;
  const t = ctx.planes.currentType;
  const P = ctx.planes as unknown as { onWater?: boolean };
  return {
    flying: ctx.game.mode === 'plane' && ctx.planes.active ? t : null,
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
