import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { HERO } from './config';
import type { HeroTarget, HeroTargetKind } from './types';

const DEG = Math.PI / 180;
const _f = new THREE.Vector3();
const _p = new THREE.Vector3();
const _e = new THREE.Vector3();
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

/**
 * H01 · what the crosshair points at, 12 Hz: one camera ray (5 km) against the world, cars, props, planes, people,
 * then a soft lock on the sky planes (4° cone): a plane near the crosshair wins over the ground behind it.
 */
export class Targeting {
  readonly target: HeroTarget = {
    kind: 'ground', point: new THREE.Vector3(), normal: new THREE.Vector3(0, 1, 0), distance: 0, ref: null, locked: false, label: '',
  };
  has = false;
  private t = 0;
  private readonly rayGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLANE | G.PROP | G.NPC);
  private readonly skip = (col: RAPIER_T.Collider): boolean => {
    const k = this.ctx.physics.tagOf(col.handle)?.kind;
    return k !== 'water' && k !== 'debris';
  };

  constructor(private ctx: GameContext) {}

  shift(dx: number, dz: number): void {
    this.target.point.x -= dx;
    this.target.point.z -= dz;
  }

  update(realDt: number, hero: THREE.Vector3, force = false): void {
    this.t -= realDt;
    if (this.t > 0 && !force) return;
    this.t = 1 / 12;
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    const tg = this.target;
    this.has = false;
    const world = ctx.physics.world;
    if (world) {
      _ray.origin.x = cam.position.x + _f.x * 1.5;
      _ray.origin.y = cam.position.y + _f.y * 1.5;
      _ray.origin.z = cam.position.z + _f.z * 1.5;
      _ray.dir.x = _f.x;
      _ray.dir.y = _f.y;
      _ray.dir.z = _f.z;
      try {
        const hit = world.castRayAndGetNormal(_ray, 5000, true, undefined, this.rayGroups, undefined, undefined, this.skip);
        if (hit) {
          const t = hit.timeOfImpact;
          tg.point.set(_ray.origin.x + _f.x * t, _ray.origin.y + _f.y * t, _ray.origin.z + _f.z * t);
          tg.normal.set(hit.normal.x, hit.normal.y, hit.normal.z);
          const tag = ctx.physics.tagOf(hit.collider.handle);
          // T7's ships tag their hull colliders data.ship = id
          const ship = (tag?.data as { ship?: unknown } | undefined)?.ship;
          tg.kind = ship !== undefined && ship !== null && ship !== '' ? 'ship' : kindOf(tag?.kind);
          tg.ref = hit.collider.handle;
          tg.locked = false;
          tg.label = tg.kind === 'ship' ? this.shipLabel(String(ship)) : tg.kind;
          tg.part = '';
          tg.distance = tg.point.distanceTo(hero);
          this.has = true;
        }
      } catch {
        /* world rebuilt */
      }
    }
    // soft lock: sky planes within 5 km inside the big cone
    const sky = ctx.missiles?.sky;
    if (sky && sky.length) {
      const off = ctx.origin.offset;
      const cosMax = Math.cos(HERO.lockBig * DEG);
      let best = -1;
      let bestCos = cosMax;
      for (let i = 0; i < sky.length; i++) {
        const sp = sky[i];
        if (sp.hit) continue;
        _p.set(sp.ax - off.x - cam.position.x, sp.alt - cam.position.y, sp.az - off.z - cam.position.z);
        const d = _p.length();
        if (d > 5000 || d < 1) continue;
        const c = (_p.x * _f.x + _p.y * _f.y + _p.z * _f.z) / d;
        if (c > bestCos && (!this.has || d < tg.distance + 40)) {
          bestCos = c;
          best = i;
        }
      }
      if (best >= 0) {
        const sp = sky[best];
        tg.point.set(sp.ax - off.x, sp.alt, sp.az - off.z);
        tg.normal.set(0, 1, 0);
        tg.kind = 'plane';
        tg.ref = sp.id;
        tg.locked = true;
        tg.label = sp.name;
        tg.part = '';
        // H05 engine sniping: a real plane within 3 km locks onto the engine nearest the crosshair
        this.snapEngine(sp.id, cam.position, _f);
        tg.distance = tg.point.distanceTo(hero);
        this.has = true;
      }
    }
  }

  /** The ship's name for the HUD (cached per id: the crosshair runs at 12 Hz). */
  private shipLabel(id: string): string {
    if (id === this.shipId) return this.shipName;
    this.shipId = id;
    let name = 'ship';
    try {
      name = (this.ctx as unknown as { ships?: { get(id: string): { name?: string } | null } }).ships?.get(id)?.name || 'ship';
    } catch {
      /* fleet gone */
    }
    this.shipName = name;
    return name;
  }
  private shipId = '';
  private shipName = 'ship';

  /** The soft lock's point moves onto the attached engine nearest the crosshair ray (tg.part = 'engineN'). */
  private snapEngine(id: number, eye: THREE.Vector3, f: THREE.Vector3): void {
    let p: ReturnType<NonNullable<GameContext['skyTraffic']>['byId']> = null;
    try {
      p = this.ctx.skyTraffic?.byId(id) ?? null;
    } catch {
      p = null;
    }
    if (!p || p.gone || p.hit) return;
    const root = p.visual.root;
    if (root.position.distanceToSquared(eye) > 3000 * 3000) return;
    const tg = this.target;
    let bestCos = -2;
    for (const e of p.visual.engines) {
      const info = p.visual.partByName[e.part];
      if (!info || info.object.parent !== root) continue; // torn off already
      _e.copy(e.thrustPoint).applyQuaternion(root.quaternion).add(root.position);
      const dx = _e.x - eye.x, dy = _e.y - eye.y, dz = _e.z - eye.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < 1) continue;
      const c = (dx * f.x + dy * f.y + dz * f.z) / d;
      if (c > bestCos) {
        bestCos = c;
        tg.point.copy(_e);
        tg.part = e.part;
        tg.label = `${p.name.split(' · ')[0]} · engine ${e.index}`;
      }
    }
  }
}

export function kindOf(k: string | undefined): HeroTargetKind {
  switch (k) {
    case 'building':
      return 'building';
    case 'parkedCar':
    case 'player':
      return 'car';
    case 'prop':
    case 'staticProp':
      return 'prop';
    case 'plane':
      return 'plane';
    case 'wreck':
      return 'piece';
    case 'npc':
      return 'npc';
    default:
      return 'ground';
  }
}
