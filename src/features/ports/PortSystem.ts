import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { disposeObject } from '../../core/Engine';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { earthHidden } from '../../world/flat';
import { Boxes, type BoxOwner, type LiveBox } from './Boxes';
import { G, RAPIER, groups } from '../../core/Physics';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { Cargo, KINDS, type SpillKind } from './Cargo';
import { PORTS } from './config';
import type { GantryCrane } from './Crane';
import { BOX, CARGO, DECK_Y, FACE_V, LIVERIES, portX, portYard, portZ, portsInRect, type PortSite } from './gen';
import { PortKit } from './kit';
import { farShellGeo, farYardGeo } from './models';
import { Port, type PortHost } from './Port';
import { PortSound } from './sound';
import { CraneCab } from './CranePlayable';
import { len2 } from '../../core/math';

/**
 * T5-N03 · the megaports system: harbour scan (every 2 s, within 12 km of the focus), one port built at a time
 * (≤ 2.5 km, sliced ctx.tasks job, dropped beyond 3.5 km), far silhouettes (deck + cranes + yard blocks, 2 draws) out
 * to 8 km, live boxes, cargo spills, fireworks cook-offs, the moored container ship (SH01 spawn), crane-fall drama
 * (slow-mo on the first one, groan, dust, D01 crush along the length, splashes, ship damage).
 */

interface FarRec {
  P: PortSite;
  group: THREE.Group;
  ver: number;
}

interface CookOff {
  p: THREE.Vector3;
  t: number;
  next: number;
}

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

/** Spawned stacks (no port): their settled boxes stay as rubble (≤ 300), with colliders. */
class LooseOwner implements BoxOwner {
  readonly list: { slot: number; m: THREE.Matrix4; col: RAPIER_T.Collider | null }[] = [];
  constructor(private sys: PortSystem) {}
  rubble(m: THREE.Matrix4, color: THREE.Color): void {
    const kit = this.sys.kit;
    if (!kit) return;
    const slot = kit.boxes.demote(m, color);
    if (slot < 0) return;
    m.decompose(_p, _qq, _s);
    const w = this.sys.ctx.physics.world;
    const col = w.createCollider(RAPIER.ColliderDesc.cuboid(_s.x / 2, _s.y / 2, _s.z / 2).setTranslation(_p.x, _p.y, _p.z).setRotation(_qq).setCollisionGroups(groups(G.WORLD, G.ALL)));
    this.sys.ctx.physics.tag(col, { kind: 'staticProp', material: 'metal' });
    this.list.push({ slot, m: m.clone(), col });
    if (this.list.length > 300) this.drop(this.list.shift()!);
  }
  touch(lb: LiveBox, p: THREE.Vector3, v: THREE.Vector3): void {
    for (const port of this.sys.ports.values()) if (port.built) port.touch(lb, p, v);
  }
  drop(r: { slot: number; col: RAPIER_T.Collider | null }): void {
    if (r.slot >= 0) this.sys.kit?.boxes.remove(r.slot);
    r.slot = -1;
    const c = r.col;
    r.col = null;
    if (!c) return;
    try {
      const w = this.sys.ctx.physics.world;
      if (w.getCollider(c.handle)) w.removeCollider(c, false);
    } catch {
      /* gone */
    }
  }
  clear(): void {
    for (const r of this.list) this.drop(r);
    this.list.length = 0;
  }
  originShift(dx: number, dz: number): void {
    for (const r of this.list) {
      r.m.elements[12] -= dx;
      r.m.elements[14] -= dz;
    }
  }
}

const _qq = new THREE.Quaternion();
const _s = new THREE.Vector3();

export class PortSystem implements FeatureSystem, PortHost {
  readonly name = 'ports';
  kit: PortKit | null = null;
  boxes: Boxes | null = null;
  cargo: Cargo | null = null;
  readonly sound: PortSound;
  readonly ports = new Map<string, Port>();
  readonly known = new Map<string, PortSite>();
  /** cranes down per port id (kept after unload: they load lying; the far shell shows them down) */
  readonly memory = new Map<string, Set<number>>();
  private far = new Map<string, FarRec>();
  private building: string | null = null;
  private scanT = 0;
  private offs: (() => void)[] = [];
  readonly focusAbs = { x: 0, z: 0 };
  private readonly prevFocus = new THREE.Vector3();
  private hasPrev = false;
  readonly vel = new THREE.Vector3();
  private cookoffs: CookOff[] = [];
  readonly ships = new Map<string, string>();
  readonly stats = { spills: 0, cranesDown: 0, cookoffs: 0, bursts: 0, tipped: 0, convoys: 0 };
  /** T5-N03-b: next port-truck convoy (game s) and its direction */
  private convoyT = 5;
  private convoyIn = true;
  private rtgSlow = true;
  private flat = false;
  private readonly scratch: PortSite[] = [];
  readonly loose = new LooseOwner(this);
  readonly cab: CraneCab;
  /** `port crane` far from any port: teleported, waiting for the build to finish */
  pendingCrane = 0;
  private candT = 0;
  private promptOn = false;
  /** PortsApi (ctx.features.ports is this system) */
  dominoes: () => string = () => 'error: not ready';
  get loaded(): number {
    return this.ports.size;
  }
  spill(kind: SpillKind | 'fireworks', at: THREE.Vector3): void {
    this.spillAt(kind, at);
  }

  constructor(readonly ctx: GameContext) {
    this.sound = new PortSound(ctx);
    this.cab = new CraneCab(ctx, this);
  }

  init(): void {
    const ctx = this.ctx;
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        for (const p of this.ports.values()) p.originShift(delta.x, delta.z);
        this.cargo?.originShift(delta.x, delta.z);
        this.loose.originShift(delta.x, delta.z);
        for (const c of this.cookoffs) {
          c.p.x -= delta.x;
          c.p.z -= delta.z;
        }
        this.prevFocus.x -= delta.x;
        this.prevFocus.z -= delta.z;
        this.cab.originShift(delta.x, delta.z);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.cleanup()),
      ctx.events.on('damage.hit', (e) => {
        const k = e.input.kind;
        if ((k !== 'explosion' && k !== 'shake') || e.input.radius < 3 || !this.ports.size) return;
        const c = e.input.position, r = e.input.radius, imp = e.input.impulse || 10;
        for (const port of this.ports.values()) {
          if (!port.built || !port.inYard(c.x, c.z, r + 30)) continue;
          port.liftRubble(c, r, imp);
          if (k === 'explosion') port.life?.blast(c, r, imp);
        }
        if (imp > 12) this.boxes?.forEachNear(c, r * 0.45, (lb) => this.boxes!.burst(lb));
      }),
    );
  }

  /** Hooks that need the rest of the game (F at a crane foot in a car). */
  private hooked = false;
  private hook(): void {
    if (this.hooked) return;
    this.hooked = true;
    const prev = this.ctx.carInteract;
    this.ctx.carInteract = () => (this.cab.candidate ? (void this.cab.boardCandidate(), true) : prev ? prev() : false);
  }

  /** Every frame in every state: the ladder candidate (4 Hz) + its prompt, a pending `port crane`. */
  uiUpdate(rdt: number): void {
    if ((this.candT -= rdt) > 0) return;
    this.candT = 0.25;
    this.hook();
    this.cab.scanCandidate();
    const want = !!this.cab.candidate;
    if (want !== this.promptOn) {
      this.promptOn = want;
      this.ctx.events.emit('prompt', { id: 'ports.board', show: want, text: want ? 'F · climb into the gantry crane' : undefined });
    }
    if (this.pendingCrane > 0) {
      this.pendingCrane -= 0.25;
      const port = this.nearestPort();
      if (port && port.dist < 3000) {
        this.pendingCrane = 0;
        const f = this.ctx.control.active.focus;
        let best = port.cranes.find((c) => c.up) ?? null;
        if (f) {
          let bd = Infinity;
          for (const c of port.cranes) {
            if (!c.up) continue;
            c.base(_p);
            const d = _p.distanceTo(f);
            if (d < bd) {
              bd = d;
              best = c;
            }
          }
        }
        if (best) {
          this.cab.prefer = { port, crane: best };
          void this.ctx.control.become('ports.crane');
        }
      }
    }
  }

  private ensureKit(): PortKit {
    if (this.kit) return this.kit;
    const kit = new PortKit(this.ctx);
    this.kit = kit;
    this.boxes = new Boxes(this.ctx, kit);
    this.boxes.onBurst = (lb, p, v) => this.onBurst(lb, p, v);
    this.cargo = new Cargo(this.ctx, kit);
    this.cargo.onSqueak = (p, n) => this.sound.squeaks(p, n);
    return kit;
  }

  // ─────────────────────────────── streaming ───────────────────────────────
  private scan(): void {
    const f = this.focusAbs;
    const R = PORTS.scanR;
    let list: PortSite[];
    try {
      list = portsInRect(f.x - R, f.z - R, f.x + R, f.z + R, this.scratch);
    } catch (err) {
      reportError('[ports] scan', err);
      return;
    }
    for (const P of list) if (!this.known.has(P.id)) this.known.set(P.id, P);
    if (this.known.size > 400) {
      for (const [id, P] of this.known) if (len2(P.ax - f.x, P.az - f.z) > 40000 && !this.ports.has(id)) this.known.delete(id);
    }
    // load / unload
    for (const port of [...this.ports.values()]) {
      const d = len2(port.P.ax - f.x, port.P.az - f.z);
      port.dist = d;
      if (d > PORTS.dropR || this.flat) this.unload(port.P.id);
    }
    if (!this.building && !this.flat) {
      let best: PortSite | null = null;
      let bd = PORTS.nearR;
      for (const P of list) {
        if (this.ports.has(P.id)) continue;
        const d = len2(P.ax - f.x, P.az - f.z);
        if (d < bd) {
          bd = d;
          best = P;
        }
      }
      if (best) this.load(best);
    }
    // far silhouettes
    const want = new Set<string>();
    if (!this.flat) {
      for (const P of list) {
        const d = len2(P.ax - f.x, P.az - f.z);
        const port = this.ports.get(P.id);
        if (d < PORTS.farR && !(port && port.built)) want.add(P.id);
      }
    }
    for (const id of [...this.far.keys()]) if (!want.has(id)) this.dropFar(id);
    for (const id of want) if (!this.far.has(id)) this.makeFar(this.known.get(id)!);
  }

  load(P: PortSite): Port | null {
    if (this.ports.has(P.id)) return this.ports.get(P.id)!;
    const kit = this.ensureKit();
    let down = this.memory.get(P.id);
    if (!down) this.memory.set(P.id, (down = new Set()));
    const port = new Port(this, P, down, kit, this.boxes!);
    leakWatch.track(port, 'ports.port');
    this.ports.set(P.id, port);
    this.building = P.id;
    const others = [...this.ports.values()].reduce((s, p) => s + (p === port ? 0 : p.stats.boxes), 0);
    const maxBoxes = Math.max(400, kit.boxes.capacity - others - 300);
    const g = port.build(maxBoxes);
    this.ctx.events.emit('perf.prewarm', { key: 'ports' });
    this.ctx.tasks.enqueue('ports', () => {
      try {
        const r = g.next();
        if (!r.done) return false;
      } catch (err) {
        reportError('[ports] build failed', err);
      }
      if (this.building === P.id) this.building = null;
      if (port.built) {
        this.dropFar(P.id);
        this.moorShip(port);
        this.ctx.events.emit('ports.loaded', { id: P.id, name: P.name });
      }
      return true;
    });
    return port;
  }

  unload(id: string): void {
    const port = this.ports.get(id);
    if (!port) return;
    if (this.building === id) {
      this.ctx.tasks.cancel('ports');
      this.building = null;
    }
    const sid = this.ships.get(id);
    if (sid) {
      this.ctx.features.ships?.despawn(sid);
      this.ships.delete(id);
    }
    this.cab.forget(port);
    port.dispose();
    leakWatch.released(port);
    this.ports.delete(id);
  }

  private makeFar(P: PortSite | undefined): void {
    if (!P || !this.kit && !this.ensureKit()) return;
    const kit = this.kit!;
    const g = new THREE.Group();
    g.userData.owner = 'ports';
    g.name = `port-far-${P.id}`;
    const o = this.ctx.origin.offset;
    g.position.set(P.ax - o.x, 0, P.az - o.z);
    g.quaternion.setFromAxisAngle(UP, P.yaw + Math.PI);
    const shell = new THREE.Mesh(farShellGeo(P, this.memory.get(P.id) ?? new Set(), !this.ctx.features.ships), kit.mat);
    shell.frustumCulled = false;
    shell.userData.owner = 'ports';
    g.add(shell);
    this.ctx.engine.scene.add(g);
    const rec: FarRec = { P, group: g, ver: 0 };
    this.far.set(P.id, rec);
    // the yard blocks (pure layout, ~2 ms) in a background slice
    this.ctx.tasks.enqueue('ports.far', () => {
      if (this.far.get(P.id) !== rec) return true;
      try {
        const Y = portYard(P, 1e9);
        const m = new THREE.Mesh(farYardGeo(Y), kit.mat);
        m.frustumCulled = false;
        m.userData.owner = 'ports';
        g.add(m);
      } catch (err) {
        reportError('[ports] far yard', err);
      }
      return true;
    }, -1);
  }

  private dropFar(id: string): void {
    const r = this.far.get(id);
    if (!r) return;
    this.far.delete(id);
    r.group.removeFromParent();
    disposeObject(r.group);
  }

  // ─────────────────────────────── the moored ship (SH01) ───────────────────────────────
  private moorShip(port: Port): void {
    const ships = this.ctx.features.ships;
    const P = port.P;
    if (this.ships.has(P.id) || port.ship || !P.berths.length) return;
    const b = P.berths[Math.floor(P.berths.length / 2)];
    let half = 0;
    if (ships) {
      try {
        const spec = ships.specs.container;
        const beam = spec ? spec.B : 40;
        const v = FACE_V - 12 - beam / 2;
        const o = this.ctx.origin.offset;
        _p.set(portX(P, b.u, v) - o.x, 0, portZ(P, b.u, v) - o.z);
        const info = ships.spawn('container', { position: _p.clone(), yaw: Math.atan2(P.tx, P.tz), speedKn: 0, exact: true });
        if (info) {
          this.ships.set(P.id, info.id);
          half = (spec ? spec.L : 300) / 2;
        }
      } catch (err) {
        reportError('[ports] moor ship', err);
      }
    }
    // T5-N03-b: SH01 off (or it refused): a static container ship at the berth
    if (!half) {
      try {
        const L = Math.max(170, Math.min(300, Math.max(b.len, P.L * 0.4)));
        const D = port.addStaticShip(b.u, L, Math.round(L / 7.2));
        half = D.L / 2;
      } catch (err) {
        reportError('[ports] static ship', err);
      }
    }
    for (const cr of port.cranes) if (half && Math.abs(cr.u - b.u) < half) cr.limitFold(0.07);
  }

  // ─────────────────────────────── PortHost (crane drama) ───────────────────────────────
  craneFell(port: Port, c: GantryCrane): void {
    c.base(_p);
    this.sound.groan(_p);
    if (port.firstFall) {
      port.firstFall = false;
      const f = this.ctx.control.active.focus;
      if (f && f.distanceTo(_p) < 2500) this.ctx.game.slowMo(PORTS.crane.slowScale, PORTS.crane.slowSeconds);
      this.ctx.events.emit('toast', { text: `🏗️ ${port.P.name}: a 90 m crane is going over, right into the next one…`, ms: 2600 });
    }
    this.ctx.events.emit('ports.craneFall', { port: port.P.id, crane: c.index });
  }

  craneContact(port: Port, c: GantryCrane, at: THREE.Vector3): void {
    this.sound.clang(at, 1.6);
    this.ctx.fx.sparks(at, UP, 1.4);
    this.ctx.fx.dust(at, 1.2, 0xb9b2a6);
    try {
      this.ctx.damage?.apply({ position: at, radius: 14, impulse: 26, kind: 'impact', source: 'ports.crane', sourceRef: c });
    } catch (err) {
      reportError('[ports] crane contact', err);
    }
    this.ctx.events.emit('collapse.domino', { position: at, count: port.stats.cranesDown + 2 });
  }

  craneLanded(port: Port, c: GantryCrane): void {
    this.stats.cranesDown++;
    const dmg = this.ctx.damage;
    for (let k = 0; k <= 6; k++) {
      c.pointAlong(k / 6, _p);
      _p.y = Math.max(_p.y - 6, DECK_Y);
      if (k % 2 === 0) this.ctx.fx.dust(_p, 2.2, 0xc9c0b2);
      try {
        dmg?.apply({ position: _p, radius: 12, impulse: 30, kind: 'crush', source: 'ports.crane', sourceRef: c, falloff: 'smooth' });
      } catch (err) {
        reportError('[ports] crane crush', err);
      }
    }
    c.pointAlong(0.5, _p);
    this.sound.thud(_p, 1.3);
    this.ctx.events.emit('collapse.impact', { position: _p.clone(), energy: 900, size: 80, kind: 'crane' });
    this.ctx.events.emit('vibrate', { pattern: [60, 40, 120] });
    void port;
  }

  boomDown(port: Port, c: GantryCrane, tip: THREE.Vector3): void {
    const sid = this.ships.get(port.P.id);
    const ships = this.ctx.features.ships;
    if (sid && ships?.damage && c.foldWTarget < 0.1) {
      try {
        ships.damage(sid, { point: tip.clone(), area: 36, energy: 6e7 });
      } catch (err) {
        reportError('[ports] ship damage', err);
      }
      this.sound.clang(tip, 2);
      this.ctx.fx.sparks(tip, UP, 1.6);
      this.ctx.events.emit('toast', { text: `🚢 the boom slams across the ship at berth`, ms: 1800 });
      return;
    }
    if (port.ship && c.foldWTarget < 0.1) {
      // the static ship: sparks, a fireball in the deck cargo, boxes knocked off into the harbour
      this.sound.clang(tip, 2);
      this.ctx.fx.sparks(tip, UP, 1.8);
      this.ctx.fx.explosion(tip, 0.9);
      _v.set(port.P.nx, 0, port.P.nz).multiplyScalar(6);
      _v.y = 3;
      for (let k = 0; k < 3; k++) {
        _t.set(tip.x + (Math.random() - 0.5) * 16, Math.max(tip.y + 4, port.ship.top + 2), tip.z + (Math.random() - 0.5) * 16);
        const lb = this.spawnStack(_t, port.P.yaw + Math.PI, 1, -1, 0)[0];
        if (lb?.body) lb.body.setLinvel(_v, true);
      }
      this.ctx.events.emit('toast', { text: `🚢 the boom slams across the ship at berth: boxes go over the side`, ms: 1800 });
      return;
    }
    if (tip.y < 3) {
      _v.set(0, -14, 0);
      this.ctx.fx.splash?.({ position: _p.set(tip.x, 0, tip.z), velocity: _v, size: 22 });
      for (let k = 1; k <= 3; k++) {
        _q.set(0, 0, 0);
        c.pointAlong(0, _q);
        _p.lerpVectors(tip, _q, k * 0.12).setY(0);
        this.ctx.fx.splash?.({ position: _p, velocity: _v, size: 12 });
      }
      this.sound.thud(tip, 1);
    }
  }

  lifeTipped(port: Port, kind: 0 | 1, p: THREE.Vector3): void {
    this.stats.tipped++;
    if (kind === 1) {
      this.sound.groan(p);
      _q.set(p.x, p.y + 12, p.z);
      this.ctx.fx.sparks(_q, UP, 1.2);
      if (this.rtgSlow) {
        this.rtgSlow = false;
        const f = this.ctx.control.active.focus;
        if (f && f.distanceTo(p) < 400) this.ctx.game.slowMo(0.5, 1.1);
      }
      this.ctx.events.emit('toast', { text: `🏗️ ${port.P.short}: a yard gantry goes over onto the stacks!`, ms: 1800 });
    } else {
      this.sound.clang(p, 1.2);
      this.ctx.events.emit('toast', { text: '🏗️ straddle carrier down!', ms: 1200 });
    }
  }

  /** T5-N03-b: send a port-truck convoy up / down the nearest terminal's access road (R04). */
  convoy(inbound?: boolean): string {
    const port = this.nearestPort();
    if (!port) return 'error: no container terminal loaded (port go first)';
    const tr = this.ctx.features.traffic;
    if (!tr?.portConvoy) return 'error: no traffic (the traffic feature is off)';
    const dirIn = inbound ?? this.convoyIn;
    const r = tr.portConvoy(`g:port.${port.P.id}`, 3 + Math.floor(Math.random() * 4), dirIn);
    if (!r.startsWith('error')) {
      this.convoyIn = !dirIn;
      this.stats.convoys++;
    }
    return r.startsWith('error') ? r : `🚛 ${port.P.short}: ${r}`;
  }

  private updateConvoys(dt: number): void {
    if ((this.convoyT -= dt) > 0) return;
    this.convoyT = 10;
    const port = this.nearestPort();
    if (!port || port.dist > PORTS.convoy.radius || !PORTS.convoy.on) return;
    const r = this.convoy();
    if (!r.startsWith('error')) this.convoyT = PORTS.convoy.every * (0.75 + Math.random() * 0.5);
  }

  burstAt(cargo: number, color: THREE.Color, p: THREE.Vector3, v: THREE.Vector3): void {
    this.spillCargo(cargo, color, p, v);
  }

  private onBurst(lb: LiveBox, p: THREE.Vector3, v: THREE.Vector3): void {
    this.spillCargo(lb.cargo, lb.color, p, v);
  }

  /** Doors fly, the cargo spills (or a fireworks box cooks off). */
  spillCargo(cargo: number, color: THREE.Color, p: THREE.Vector3, v: THREE.Vector3): void {
    this.stats.bursts++;
    this.sound.burst(p);
    try {
      this.ctx.damage?.debris.burst(p, { count: 4, size: 1.3, look: 'metal', color: color.getHex(), velocity: v, speed: 6 });
    } catch {
      /* debris is optional */
    }
    const kind = CARGO[cargo] ?? 'empty';
    if (kind === 'empty') return;
    this.stats.spills++;
    if (kind === 'fireworks') {
      if (this.cookoffs.length < 6) this.cookoffs.push({ p: p.clone(), t: 0, next: 0.3 });
      this.stats.cookoffs++;
      return;
    }
    this.ensureKit();
    this.cargo!.spill(kind as SpillKind, p, v);
  }

  private updateCookoffs(dt: number): void {
    const chain = this.ctx.features.chain as unknown as { launchShellsAt?: (ax: number, ay: number, az: number, n: number, finale: boolean) => void } | undefined;
    for (let i = this.cookoffs.length - 1; i >= 0; i--) {
      const c = this.cookoffs[i];
      c.t += dt;
      if (c.t > PORTS.fireworksSeconds) {
        this.cookoffs.splice(i, 1);
        continue;
      }
      if ((c.next -= dt) > 0) continue;
      c.next = 0.15 + Math.random() * 0.4;
      const o = this.ctx.origin.offset;
      const fin = c.t > PORTS.fireworksSeconds - 2;
      if (chain?.launchShellsAt) chain.launchShellsAt(c.p.x + o.x, c.p.y, c.p.z + o.z, fin ? 6 : 1 + Math.floor(Math.random() * 3), fin);
      else {
        _p.set(c.p.x + (Math.random() - 0.5) * 30, c.p.y + 20 + Math.random() * 60, c.p.z + (Math.random() - 0.5) * 30);
        this.ctx.fx.explosion(_p, 0.6 + Math.random() * 0.6);
      }
      this.ctx.fx.sparks(c.p, UP, 1);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const f = ctx.control.active.focus;
    const rdt = ctx.engine.realDt;
    if (f) {
      this.focusAbs.x = f.x + o.x;
      this.focusAbs.z = f.z + o.z;
      if (this.hasPrev && dt > 0) {
        _v.subVectors(f, this.prevFocus).divideScalar(Math.max(1e-3, dt));
        if (_v.lengthSq() < 300 * 300) this.vel.lerp(_v, Math.min(1, dt * 12));
        else this.vel.set(0, 0, 0);
      }
      this.prevFocus.copy(f);
      this.hasPrev = true;
    }
    this.flat = earthHidden(ctx);
    if ((this.scanT -= rdt) <= 0) {
      this.scanT = 2;
      this.scan();
    }
    if (!this.kit) return;
    for (const port of this.ports.values()) {
      port.update(dt, rdt, f, this.vel);
      if (f && port.built && port.dist < 2600) port.ram(f, this.vel, ctx.game.mode === 'plane' ? 6 : 1.1);
    }
    if (this.ports.size) this.updateConvoys(dt);
    this.boxes?.update(dt);
    this.cargo?.update(dt);
    if (this.cookoffs.length) this.updateCookoffs(dt);
  }

  /** Nearest loaded (built) port. */
  nearestPort(): Port | null {
    let best: Port | null = null;
    for (const p of this.ports.values()) if (p.built && (!best || p.dist < best.dist)) best = p;
    return best;
  }

  /** Known ports nearest first (`search` asks the harbour cells within 40 km on demand: commands only). */
  list(search: boolean): { P: PortSite; dist: number; port: Port | null }[] {
    const f = this.focusAbs;
    if (search) {
      try {
        for (const P of portsInRect(f.x - 40000, f.z - 40000, f.x + 40000, f.z + 40000, [])) this.known.set(P.id, P);
      } catch (err) {
        reportError('[ports] search', err);
      }
    }
    const out: { P: PortSite; dist: number; port: Port | null }[] = [];
    for (const P of this.known.values()) out.push({ P, dist: len2(P.ax - f.x, P.az - f.z), port: this.ports.get(P.id) ?? null });
    out.sort((a, b) => a.dist - b.dist);
    return out;
  }

  /** Spill a kind right here (command / god item): a box bursts at the LOCAL point. */
  spillAt(kind: SpillKind | 'fireworks', p: THREE.Vector3): void {
    const idx = CARGO.indexOf(kind);
    this.ensureKit();
    _v.set(0, 4, 0);
    this.spillCargo(idx < 0 ? 1 : idx, new THREE.Color(0xd9503f), p, _v);
  }

  /**
   * Spawnable stacks: n boxes stacked at a LOCAL ground point (height = extra drop height; cargo −1 = seeded mix).
   * A duck container dropped from 16 m bursts on landing.
   */
  spawnStack(p: THREE.Vector3, yaw: number, n: number, cargo: number, height = 0): LiveBox[] {
    this.ensureKit();
    const out: LiveBox[] = [];
    _qq.setFromAxisAngle(UP, yaw);
    for (let k = 0; k < n; k++) {
      _p.set(p.x, p.y + height + BOX.h * (k + 0.5) + 0.05, p.z);
      _m.compose(_p, _qq, _s.set(BOX.w, BOX.h - 0.02, BOX.l40));
      const c = cargo >= 0 ? cargo : Math.floor(Math.random() * (CARGO.length - 1));
      const lb = this.boxes!.spawn(_m, new THREE.Color(LIVERIES[Math.floor(Math.random() * LIVERIES.length)]), c, (c ? PORTS.massFull : PORTS.massEmpty) * 2, null, null, this.loose);
      if (lb) out.push(lb);
    }
    return out;
  }

  /** Physics-budget cleanup: drop the rubble lists, live boxes and spills. */
  cleanup(): void {
    this.boxes?.clear();
    this.cargo?.clear();
    this.loose.clear();
    for (const p of this.ports.values()) p.clearRubble();
  }

  reset(): number {
    let n = 0;
    for (const p of this.ports.values()) {
      if (!p.built) continue;
      p.reset();
      n++;
    }
    this.cargo?.clear();
    this.cookoffs.length = 0;
    this.memory.clear();
    this.rtgSlow = true;
    for (const [id, p] of this.ports) this.memory.set(id, p.down);
    return n;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const id of [...this.ports.keys()]) this.unload(id);
    for (const id of [...this.far.keys()]) this.dropFar(id);
    this.cargo?.dispose();
    this.kit?.dispose();
    this.kit = null;
    void KINDS;
    void _m;
  }
}
