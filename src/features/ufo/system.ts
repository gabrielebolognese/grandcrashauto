import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry } from '../../game/registry';
import { buildBeam, buildLaser, buildShadow } from './Beam';
import { UFO } from './config';
import { Mothership, type UfoAssets } from './Mothership';
import { UfoSound } from './sound';
import { buildDroneGeometry, buildGlowBalls, buildHullGeometry, buildRimLights, makeHullMaterial } from './UfoMesh';

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/** Y04 · owner of the (one) mothership: assets, spawn / dismiss, the `ufo` command, state. */
export class UfoSystem implements FeatureSystem {
  readonly name = 'ufo';
  ship: Mothership | null = null;
  private as: UfoAssets | null = null;
  private partial: Omit<UfoAssets, 'hullGeo' | 'droneGeo'> | null = null;
  private offs: (() => void)[] = [];
  spawns = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    // materials + the small instanced meshes now (their programs compile behind the loading bar); the hull geometry
    // on the first spawn
    try {
      const hull = makeHullMaterial();
      const rim = buildRimLights();
      const glow = buildGlowBalls();
      const beam = buildBeam();
      const laser = buildLaser();
      const shadow = buildShadow();
      this.partial = {
        hullMat: hull.material, hullU: hull.uniforms, rim: rim.mesh, rimU: rim.uniforms, glow: glow.mesh,
        beam: beam.mesh, beamU: beam.uniforms, laser: laser.mesh, laserU: laser.uniforms, shadow: shadow.mesh, shadowU: shadow.uniforms,
        sound: new UfoSound(ctx),
      };
      for (const m of [rim.mesh, glow.mesh]) m.userData.owner = 'ufo';
      warmMaterials(ctx, [
        { material: hull.material },
        { material: hull.material, instanced: true },
        { material: rim.material, instanced: true },
        { material: glow.material, instanced: 'color' },
        { material: beam.material, geometry: beam.mesh.geometry },
        { material: laser.material, geometry: laser.mesh.geometry },
        { material: shadow.material, geometry: shadow.mesh.geometry },
      ]);
    } catch (err) {
      reportError('[ufo] init failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', (e) => this.ship?.onShift(e.delta.x, e.delta.z)),
      ctx.events.on('physicsBudget.cleanup', () => {
        if (this.ship && this.ship.state === 'wreck') this.dismiss();
      }),
    );
  }

  private assets(): UfoAssets | null {
    if (this.as) return this.as;
    const p = this.partial;
    if (!p) return null;
    const segs = this.ctx.quality.level === 'low' ? 64 : 96;
    this.as = { ...p, hullGeo: buildHullGeometry(segs), droneGeo: buildDroneGeometry() };
    return this.as;
  }

  update(dt: number): void {
    const s = this.ship;
    if (!s) return;
    try {
      s.update(dt);
    } catch (err) {
      reportError('[ufo] update failed', err);
      this.dismiss();
    }
  }

  fixedUpdate(dt: number): void {
    try {
      this.ship?.fixedUpdate(dt);
    } catch (err) {
      reportError('[ufo] fixed step failed', err);
    }
  }

  /** Spawn over ABSOLUTE (ax, az): replaces the previous one. */
  spawn(ax: number, az: number, where: string): string {
    const as = this.assets();
    if (!as) return 'error: ufo assets failed (see the debug overlay)';
    this.ship?.dispose();
    this.ship = null;
    this.ship = new Mothership(this.ctx, as, ax, az);
    this.spawns++;
    this.ctx.events.emit('ufo', { state: 'arrive', position: this.ship.group.position });
    this.ctx.events.emit('toast', { text: '🛸 Something is coming out of the clouds…', ms: 2600 });
    return `ufo: a ${Math.round(UFO.diameter)} m mothership descends over ${where} (${Math.round(UFO.arriveS)} s from ${km(UFO.arriveFrom)}, hovers at ${Math.round(UFO.altitude)} m)`;
  }

  dismiss(): string {
    if (!this.ship) return 'ufo: none';
    this.ship.dispose();
    this.ship = null;
    return 'ufo: dismissed';
  }

  /** Nearest city to the player (ABSOLUTE): the start city or any 'city' place. */
  nearestCity(): { x: number; z: number; name: string } | null {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const p = ctx.control.handoff().position;
    const px = p.x + o.x, pz = p.z + o.z;
    let best: { x: number; z: number; name: string } | null = ctx.commands.findTarget(['downtown']);
    let bd = best ? (best.x - px) ** 2 + (best.z - pz) ** 2 : Infinity;
    for (const pl of registry.placesCached(ctx)) { // T1 hook (Z09-g): no cold provider sweep
      if (pl.category !== 'city' || !Number.isFinite(pl.ax) || !Number.isFinite(pl.az)) continue;
      const d = (pl.ax - px) ** 2 + (pl.az - pz) ** 2;
      if (d < bd) {
        bd = d;
        best = { x: pl.ax, z: pl.az, name: pl.name };
      }
    }
    return best;
  }

  // ─────────────────────────────── command ───────────────────────────────
  command(args: string[]): string {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const w = args.filter((x) => x !== 'the' && x !== 'a');
    const verb = w[0] ?? '';
    const s = this.ship;
    switch (verb) {
      case 'off':
      case 'dismiss':
      case 'clear':
      case 'remove':
        return this.dismiss();
      case 'status':
      case 'state':
      case 'info':
        return this.describe();
      case 'pods': {
        if (!s || !s.alive) return 'error: no mothership (ufo over city)';
        const n = s.killPods();
        return `ufo: ${n} pods bursting one by one; the bay opens when the last one goes`;
      }
      case 'down':
      case 'kill':
      case 'crash': {
        if (!s || !s.alive) return 'error: no mothership (ufo over city)';
        s.down();
        return `ufo: every pod pops, the core blows, it falls for ${Math.round(UFO.fall.seconds)} s and splits in two`;
      }
      case 'drones': {
        if (!s || !s.alive) return 'error: no mothership (ufo over city)';
        if (s.drones.released) return `ufo: drones already out (${s.drones.live} left)`;
        s.releaseDrones();
        return `ufo: ${s.drones.count} attack saucers launched at you`;
      }
      case 'beam': {
        if (!s || !s.alive) return 'error: no mothership (ufo over city)';
        const rest = w.slice(1);
        const q = rest.join(' ');
        if (q === 'off' || q === 'stop') {
          s.beamOn = false;
          return 'ufo beam: off';
        }
        if (!q || q === 'auto' || q === 'on') {
          s.beamAt('auto');
          return `ufo beam: sweeping (now: ${s.beamName})`;
        }
        if (q === 'me' || q === 'you' || q === 'player') {
          s.beamAt('me', undefined, undefined, 'you');
          return `ufo beam: locked on you for ${Math.round(UFO.beam.hold)} s (turbo or drive out of the cone to escape)`;
        }
        if (rest[0] === 'nearest' || rest[0] === 'car' || q === 'nearest car') {
          const p = ctx.control.handoff().position;
          const sx = s.ax - o.x, sz = s.az - o.z;
          // the car nearest to you when you are under it, else nearest to the disc
          const dp = Math.sqrt((p.x - sx) ** 2 + (p.z - sz) ** 2);
          const c = s.nearestCar(dp < UFO.beam.range ? p.x : sx, dp < UFO.beam.range ? p.z : sz, UFO.beam.range);
          if (!c) {
            s.beamAt('auto');
            return `ufo beam: no traffic car within ${UFO.beam.range} m: sweeping (${s.beamName})`;
          }
          s.beamAt('point', c.x, c.z, 'the nearest car');
          return `ufo beam: on the nearest car (${Math.round(Math.sqrt((c.x - s.ax) ** 2 + (c.z - s.az) ** 2))} m from the disc's axis)`;
        }
        const t = ctx.commands.findTarget(rest[0] === 'at' ? rest.slice(1) : rest);
        if (!t) return 'error: ufo beam <nearest car | me | at <place> | X Z | auto | off>';
        s.beamAt('point', t.x, t.z, t.name);
        return `ufo beam: at ${t.name}`;
      }
      case 'laser':
      case 'lase':
      case 'fire': {
        if (!s || !s.alive) return 'error: no mothership (ufo over city)';
        const rest = w.slice(1).filter((x) => x !== 'at');
        const q = rest.join(' ');
        if (!q || q === 'nearest tower' || q === 'tower' || q === 'nearest building' || q === 'building' || q === 'auto') {
          const name = s.fireLaser(null);
          return `ufo laser: charging at ${name} (${UFO.laser.charge} s charge, ${UFO.laser.burn} s burn)`;
        }
        if (q === 'me' || q === 'you') {
          const p = ctx.control.handoff().position;
          s.fireLaser({ x: p.x + o.x, y: p.y, z: p.z + o.z, name: 'you' });
          return 'ufo laser: at you';
        }
        const t = ctx.commands.findTarget(rest);
        if (!t) return 'error: ufo laser <nearest tower | me | place | X Z>';
        const ay = ctx.commands.aimAt(t.x, t.z);
        const gy = ctx.world.groundHeightAt(t.x - o.x, t.z - o.z);
        const y = ay !== null ? ay * 0.6 + gy * 0.4 : gy + 1;
        s.fireLaser({ x: t.x, y, z: t.z, name: t.name });
        return `ufo laser: charging at ${t.name}`;
      }
      default: {
        // spawn: ufo [over city | over me | here | at <where> | X Z]
        let rest = w;
        if (rest[0] === 'spawn' || rest[0] === 'on') rest = rest.slice(1);
        if (rest[0] === 'over' || rest[0] === 'at' || rest[0] === 'above') rest = rest.slice(1);
        const q = rest.join(' ');
        if (q === 'me' || q === 'here' || q === 'you') {
          const p = ctx.control.handoff().position;
          return this.spawn(p.x + o.x, p.z + o.z, 'you');
        }
        if (!q || q === 'city' || q === 'nearest city' || q === 'town') {
          const c = this.nearestCity();
          if (!c) {
            const p = ctx.control.handoff().position;
            return this.spawn(p.x + o.x, p.z + o.z, 'you (no city found)');
          }
          return this.spawn(c.x, c.z, c.name);
        }
        const t = ctx.commands.findTarget(rest);
        if (!t) return 'error: ufo [over city | over me | at <place> | X Z] · ufo beam … · ufo laser … · ufo pods · ufo down · ufo off';
        return this.spawn(t.x, t.z, t.name);
      }
    }
  }

  describe(): string {
    const s = this.ship;
    if (!s) return 'ufo: none (ufo over city)';
    const st = this.state() as Record<string, unknown>;
    return `ufo: ${s.state} at ${Math.round(s.ax)} ${Math.round(s.az)} alt ${Math.round(s.y - s.groundY)} m · pods ${st.pods}/8 · core ${Math.round(s.coreHp)} HP · beam ${s.beamOn ? `on (${s.beamName})` : 'off'}, lifted ${st.lifted}, abducted ${st.abducted} · drones ${s.drones.live}`;
  }

  state(): unknown {
    const s = this.ship;
    if (!s) return { state: 'off' };
    const ab = s.lift.abducted;
    return {
      state: s.state,
      x: Math.round(s.ax),
      z: Math.round(s.az),
      alt: Math.round(s.y - s.groundY),
      pods: s.podsLeft,
      coreHp: Math.round(s.coreHp),
      lifted: s.lift.n + s.lift.floating,
      abducted: ab.cars + ab.cows + ab.people,
      abductedKinds: { cars: ab.cars, cows: ab.cows, people: ab.people },
      beam: s.beamOn ? s.beamName : 'off',
      laser: s.laser.phase === 'idle' ? 'idle' : `${s.laser.phase} → ${s.laser.name}`,
      drones: s.drones.live,
    };
  }

  /** LOCAL aim point of the live mothership (homing, director). */
  aim(out: THREE.Vector3): THREE.Vector3 | null {
    const s = this.ship;
    if (!s || !s.alive) return null;
    return s.aimPoint(out);
  }

  dispose(): void {
    this.ship?.dispose();
    this.ship = null;
    for (const f of this.offs) f();
    this.offs.length = 0;
    const a = this.as ?? this.partial;
    if (a) {
      a.sound.stopAll();
      for (const m of [a.rim, a.glow, a.beam, a.laser, a.shadow]) {
        m.removeFromParent();
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      }
      a.hullMat.dispose();
    }
    this.as?.hullGeo.dispose();
    this.as?.droneGeo.dispose();
    this.as = null;
    this.partial = null;
  }
}
