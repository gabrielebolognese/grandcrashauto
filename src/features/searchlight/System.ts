import type * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import { Balloons } from './Balloons';
import { Cables } from './Cables';
import type { FeatureSystem } from '../../game/features';
import { SCFG } from './config';
import { RaidCams } from './Cams';
import { FlakGun } from './FlakGun';
import { NightFighters } from './NightFighters';
import { Raid } from './Raid';
import { Raider } from './Raider';
import { PLAYER_KEY } from './targets';
import type { RaidPhase, RaidStartOpts, SearchlightApi } from './types';
import './searchlight.css';

/**
 * T7-N09 · the feature system: owns the raid (Raid.ts) and its parts, the AIR RAID chip menu, the public API
 * (`ctx.features.searchlight`). Commands / god items / Codex live in index.ts.
 */
export class SearchlightSystem implements FeatureSystem, SearchlightApi {
  readonly name = 'searchlight';
  readonly raid: Raid;
  private menu: HTMLDivElement | null = null;
  /** Extra chip-menu entries (flak gun, watch the stream) added by the other parts. */
  readonly menuItems: { label: string; run: () => void }[] = [];
  /** Balloons.ts: `raid cut nearest` / `raid balloon shoot n`. */
  cutHook: (() => string) | null = null;
  balloonsSys: Balloons | null = null;
  cables: Cables | null = null;
  private offs: (() => void)[] = [];
  shootHook: ((n: number) => string) | null = null;

  readonly gun: FlakGun;
  readonly raider: Raider;
  readonly cams: RaidCams;

  constructor(readonly ctx: GameContext) {
    this.raid = new Raid(ctx);
    this.gun = new FlakGun(ctx, this.raid);
    this.raider = new Raider(ctx, this.raid);
    this.cams = new RaidCams(ctx, this.raid, () => this.balloonsSys);
    this.menuItems.push(
      { label: '💥 Man a flak gun', run: () => void this.gun.become().then((r) => r.startsWith('error') && this.toast(r)) },
      { label: '🎥 Watch the stream', run: () => this.toast(this.cams.start('cone'), 1200) },
      { label: '✈ Lead the raid (fly the lead bomber)', run: () => void this.raider.lead().then((r) => r.startsWith('error') && this.toast(r)) },
    );
    ctx.features.searchlight = this;
  }

  init(): void {
    const ctx = this.ctx;
    this.raid.init();
    this.raid.onChip = () => this.toggleMenu();
    this.gun.init();
    this.raider.init();
    const B = new Balloons(ctx);
    this.balloonsSys = B;
    this.raid.parts.balloons = B;
    const C = new Cables(ctx, B, this.raid);
    this.cables = C;
    this.cutHook = () => C.cutNearest();
    this.shootHook = (n) => C.shoot(n);
    try {
      warmMaterials(ctx, [
        { material: B.mesh.material as THREE.Material, instanced: 'color', geometry: B.mesh.geometry },
        { material: B.trucks.material as THREE.Material, instanced: true, geometry: B.trucks.geometry },
        { material: B.lines.material as THREE.Material, line: true, geometry: B.lines.geometry },
      ]);
    } catch {
      /* best effort */
    }
    const W = ctx.weapons as unknown as Weapons | undefined;
    let last = -1;
    if (W?.addRenderHook) {
      this.offs.push(
        W.addRenderHook((t, now) => {
          const dt = last < 0 ? 0 : Math.max(0, Math.min(0.1, now - last));
          last = now;
          C.render(t, dt);
        }),
      );
    }
    this.offs.push(
      ctx.events.on('originShift', (e) => C.shift(e.delta.x, e.delta.z)),
      // any shot fired through a balloon bursts it (rays: guns, cannons, the flak gun's tracers)
      ctx.events.on('weaponFired', (e) => {
        if (!this.raid.active || !B.n) return;
        B.rayHit(e.position.x, e.position.y, e.position.z, e.dir.x, e.dir.y, e.dir.z, 2500);
      }),
    );
  }

  update(dt: number): void {
    this.raid.update(dt);
    if (this.raid.active) this.cables?.update(dt);
    this.gun.update(dt);
    this.raider.update();
  }

  /** The `searchlightcam` helper feature (postCamera −2): the flak gun's camera before X01 reads it. */
  cameraUpdate(realDt: number): void {
    this.gun.camera(realDt);
  }

  uiUpdate(): void {
    if (this.menu && !this.raid.active) this.closeMenu();
  }

  dispose(): void {
    this.closeMenu();
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cams.stop();
    this.gun.dispose();
    this.raider.dispose();
    this.raid.dispose();
    this.balloonsSys?.dispose();
  }

  // ───────────────────────────── chip menu ─────────────────────────────
  private toggleMenu(): void {
    if (this.menu) {
      this.closeMenu();
      return;
    }
    const m = document.createElement('div');
    m.className = 'sl-menu keep';
    const title = document.createElement('div');
    title.className = 'sl-title';
    title.textContent = `🚨 AIR RAID · ${this.raid.name}`;
    m.appendChild(title);
    const add = (label: string, run: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeMenu();
        run();
      });
      m.appendChild(b);
    };
    for (const it of this.menuItems) add(it.label, it.run);
    add('🕊 End the raid', () => this.toast(this.stop()));
    add('✕ Close', () => undefined);
    document.body.appendChild(m);
    this.menu = m;
  }

  private closeMenu(): void {
    this.menu?.remove();
    this.menu = null;
  }

  toast(text: string, ms = 2000): void {
    if (text) this.ctx.events.emit('toast', { text: text.replace(/^error:\s*/, '⚠ '), ms });
  }

  // ───────────────────────────── API ─────────────────────────────
  get active(): boolean {
    return this.raid.active;
  }

  get phase(): RaidPhase {
    return this.raid.phase;
  }

  start(ax?: number, az?: number, o?: RaidStartOpts): string {
    const off = this.ctx.origin.offset;
    if (ax === undefined || az === undefined) {
      const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
      ax = f.x + off.x;
      az = f.z + off.z;
    }
    return this.raid.start(ax, az, o ?? {});
  }

  stop(): string {
    return this.raid.stop();
  }

  private need(): string | null {
    return this.raid.active ? null : 'error: no raid running (raid here)';
  }

  lights(on: boolean): string {
    const e = this.need();
    if (e) return e;
    this.raid.lights.setOn(on);
    return on ? '🔦 searchlights on' : '🔦 searchlights off';
  }

  flak(on: boolean): string {
    const e = this.need();
    if (e) return e;
    this.raid.flak.on = on;
    if (!on) this.raid.flak.barrage = null;
    return on ? '💥 flak batteries firing' : '🔇 flak holds fire';
  }

  balloons(on: boolean): string {
    const e = this.need();
    if (e) return e;
    const b = this.raid.parts.balloons;
    if (!b) return 'error: no balloons in this build';
    b.setOn(on);
    return on ? '🎈 balloons going up' : '🎈 balloons winched down';
  }

  stream(on: boolean, size?: number): string {
    const e = this.need();
    if (e) return e;
    const S = this.raid.stream;
    if (!on) {
      S.on = false;
      return '✈ no more waves (the ones in the air fly on)';
    }
    S.closeNext = true;
    const n = S.wave(Math.max(1, Math.min(40, size ?? Math.round(SCFG.sizeMin + Math.random() * (SCFG.sizeMax - SCFG.sizeMin)))));
    S.start(SCFG.waveMin + Math.random() * (SCFG.waveMax - SCFG.waveMin), size ?? 0);
    return `✈ bomber wave inbound · ${n} Stormcrows at ${SCFG.streamAlt} m`;
  }

  cone(target = 'nearest'): string {
    const e = this.need();
    if (e) return e;
    const R = this.raid;
    if (!R.lights.anyOn) R.lights.setOn(true);
    const T = R.T;
    let t = null;
    if (target === 'player' || target === 'me') t = T.byKey(PLAYER_KEY);
    else {
      const c = this.ctx.engine.camera.position;
      let bd = Infinity;
      for (let i = 0; i < T.n; i++) {
        const x = T.list[i];
        if (x.key === PLAYER_KEY) continue;
        const d = x.pos.distanceToSquared(c);
        if (d < bd) {
          bd = d;
          t = x;
        }
      }
    }
    if (!t) return target === 'player' ? 'error: you are not flying over the raid (fly in above 120 m)' : 'error: nothing in the sky to cone yet';
    const n = R.lights.coneTarget(t, SCFG.call + 1);
    return `🔦 ${n} lights coning ${t.key === PLAYER_KEY ? 'you' : t.kind}`;
  }

  /**
   * N09-b · Places ▸ a city ▸ Air raid here: a night raid on that place (full build-up: sirens first); when you are
   * more than 3 km away you are teleported there first (on the ground: the sirens wind up around you).
   */
  raidPlace(ax: number, az: number, name: string, placeId?: string): string {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const f = ctx.control.active.focus ?? ctx.engine.camera.position;
    const far = (f.x + off.x - ax) ** 2 + (f.z + off.z - az) ** 2 > 3000 * 3000;
    ctx.events.emit('perf.prewarm', { key: 'searchlight' });
    const r = this.start(ax, az, { night: true, name });
    if (far) {
      const id = placeId && /^[a-z0-9._-]+$/.test(placeId) ? placeId : `at ${Math.round(ax)} ${Math.round(az)}`;
      try {
        ctx.commands.run(`teleport ${id}`);
      } catch {
        /* the raid runs anyway */
      }
    }
    return r;
  }

  /**
   * N09-b · night fighters: on = the default for raids from now (SCFG.fighters) and, in a raid, `pairs` pairs scramble
   * now (default: the machine's count, at least one); off = the ones up climb away as ordinary traffic.
   */
  fighters(on: boolean, pairs?: number): string {
    SCFG.fighters = on;
    const F = this.raid.fighters;
    if (!on) {
      const n = F.end(false);
      return n ? `🌙 ${n} night fighters break off and climb away` : '🌙 night fighters off for the next raids';
    }
    if (!this.raid.active) return `🌙 night fighters on: they scramble with the first bomber wave${SCFG.fighterHunt ? ' (and they hunt you too)' : ''}`;
    const n = Math.max(1, Math.min(4, Math.round(pairs ?? Math.max(1, NightFighters.wanted(this.ctx)))));
    return F.launch(n);
  }

  cutNearest(): string {
    return this.cutHook ? this.cutHook() : 'error: no balloon curtain in this build';
  }

  shootBalloons(n = 1): string {
    return this.shootHook ? this.shootHook(n) : 'error: no balloon curtain in this build';
  }

  info(): Record<string, unknown> {
    return this.raid.info();
  }
}

