import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { WeaponHost, WeaponMount } from '../weapons/types';
import { weaponDef } from '../weapons/registry';
import { JUNK } from './config';
import type { Machine } from './Machine';
import { JUNK_HOOK } from '../../vehicle/junkHook';

/**
 * T6-N15-b · The build's Mounted gun / Turret parts are the car's real weapon mounts (V08-style): while a Junkworks
 * machine is driven, X01's car host fires its guns (`gun*` mounts) from the gun parts' twin barrels (no gun part: the
 * turret barrels) and its launchers (`pod*`) from the turret barrels (no turret: the gun barrels). X01's own spots are
 * moved onto the muzzles (restored when the machine goes), extra muzzles become extra mounts `gunJ*` / `podJ*` so a
 * three-gun build alternates over six barrels. A torn-off gun stops firing. Every shot kicks the chassis back at the
 * muzzle (a turret cannon rocks the whole contraption).
 *
 * Runs in the feature's update (preVehicle slot): before X01 (postCamera) fires in the same frame, after X02 / V08
 * moved their mounts in the previous one, so the junk muzzles always win while the machine has weapon parts.
 */

/** Muzzle offsets in the part's own frame, × (hx, hy, hz) of the unrotated part (see parts.ts looks). */
const GUN_BARRELS: readonly (readonly [number, number, number])[] = [
  [0.2, 0, 0.98],
  [-0.2, 0, 0.98],
];
const TURRET_BARREL: readonly [number, number, number] = [0, 0, 1.1];

interface Muzzle {
  part: number;
  local: THREE.Vector3;
  dir: THREE.Vector3;
}

const _p = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };

export class JunkGuns {
  private all: Muzzle[] = [];
  private guns: Muzzle[] = [];
  private pods: Muzzle[] = [];
  private builtFor: Machine | null = null;
  private builtDetached = -1;
  private host: WeaponHost | null = null;
  /** X01 / V08 / X02 mount locals we moved (restored on release) */
  private saved = new Map<WeaponMount, { local: THREE.Vector3; dir: THREE.Vector3 }>();
  private extras: WeaponMount[] = [];
  private extraPool: WeaponMount[] = [];
  /** mounts we own this frame (recoil lookup) */
  private owned = new Set<string>();
  /** shots fired from the parts (agent state) */
  shots = 0;

  constructor(private ctx: GameContext) {
    ctx.events.on('weaponFired', (e) => {
      if (e.host !== 'car' || !e.mount || !this.owned.has(e.mount)) return;
      this.shots++;
      this.recoil(e.weapon, e.position, e.dir);
    });
  }

  /** Muzzles of the parts still bolted on (rebuilt when the machine or its detached count changes). */
  private rebuild(m: Machine): void {
    this.builtFor = m;
    this.builtDetached = m.detached;
    this.all.length = 0;
    this.guns.length = 0;
    this.pods.length = 0;
    const cell = JUNK.cell;
    const gunM: Muzzle[] = [], turM: Muzzle[] = [];
    for (let i = 0; i < m.L.parts.length; i++) {
      if (!m.on[i]) continue;
      const lp = m.L.parts[i];
      const d = lp.placed.def;
      if (d.kind !== 'gun') continue;
      const hx = d.size[0] * cell * 0.5, hy = d.size[1] * cell * 0.5, hz = d.size[2] * cell * 0.5;
      const offs = d.id === 'turret' ? [TURRET_BARREL] : GUN_BARRELS;
      for (const o of offs) {
        const mz: Muzzle = {
          part: i,
          local: new THREE.Vector3(o[0] * hx, o[1] * hy + 0.05, o[2] * hz).applyQuaternion(lp.quat).add(lp.pos),
          dir: new THREE.Vector3(0, 0, 1).applyQuaternion(lp.quat),
        };
        (d.id === 'turret' ? turM : gunM).push(mz);
        this.all.push(mz);
      }
    }
    for (const x of gunM.length ? gunM : turM) this.guns.push(x);
    for (const x of turM.length ? turM : gunM) this.pods.push(x);
  }

  /** Every frame (the system's update). */
  update(m: Machine | null): void {
    const w = this.ctx.weapons;
    const h = w?.host ?? null;
    if (!m || !m.alive || !h || h.id !== 'player.car' || this.ctx.game.mode !== 'car') {
      this.release();
      return;
    }
    if (m !== this.builtFor || m.detached !== this.builtDetached) this.rebuild(m);
    if (!this.all.length) {
      this.release();
      return;
    }
    if (h !== this.host) this.release();
    this.host = h;
    JUNK_HOOK.ownsGuns = true;
    const ms = h.mounts;
    // our extras out first (re-added below in a stable order)
    for (const x of this.extras) {
      const k = ms.indexOf(x);
      if (k >= 0) ms.splice(k, 1);
    }
    this.extras.length = 0;
    this.owned.clear();
    let gi = 0, pi = 0;
    for (let k = 0; k < ms.length; k++) {
      const mt = ms[k];
      if (mt.store) continue; // a store mount (V08 turret minigun, the dropper) keeps its own spot
      const gun = mt.name.startsWith('gun');
      if (!gun && !mt.name.startsWith('pod')) continue;
      const list = gun ? this.guns : this.pods;
      const mz = list[(gun ? gi++ : pi++) % list.length];
      if (!this.saved.has(mt)) this.saved.set(mt, { local: mt.local.clone(), dir: mt.dir.clone() });
      mt.local.copy(mz.local);
      mt.dir.copy(mz.dir);
      this.owned.add(mt.name);
    }
    // more barrels than mounts: one extra mount each (the gun alternation walks every barrel)
    let e = 0;
    for (; gi < this.guns.length; gi++) this.addExtra(ms, `gunJ${e}`, this.guns[gi], e++);
    for (; pi < this.pods.length; pi++) this.addExtra(ms, `podJ${e}`, this.pods[pi], e++);
  }

  private addExtra(ms: WeaponMount[], name: string, mz: Muzzle, i: number): void {
    let x = this.extraPool[i];
    if (!x) x = this.extraPool[i] = { name, local: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1) };
    x.name = name;
    x.local.copy(mz.local);
    x.dir.copy(mz.dir);
    ms.push(x);
    this.extras.push(x);
    this.owned.add(name);
  }

  /** Give X01 / V08 / X02 their spots back, take our extra mounts off the host. */
  release(): void {
    if (this.host) {
      const ms = this.host.mounts;
      for (const x of this.extras) {
        const k = ms.indexOf(x);
        if (k >= 0) ms.splice(k, 1);
      }
    }
    this.extras.length = 0;
    for (const [mt, s] of this.saved) {
      mt.local.copy(s.local);
      mt.dir.copy(s.dir);
    }
    this.saved.clear();
    this.owned.clear();
    this.host = null;
    JUNK_HOOK.ownsGuns = false;
    if (this.builtFor && !this.builtFor.alive) this.builtFor = null;
  }

  /** The shot pushes the chassis back at the muzzle (N·s by category, × JUNK.recoil). */
  private recoil(weapon: string, at: THREE.Vector3, dir: THREE.Vector3): void {
    const b = this.ctx.vehicle.chassis;
    if (!b || JUNK.recoil <= 0) return;
    const def = weaponDef(weapon);
    const cat = def?.category ?? 'gun';
    const k = cat === 'gun' ? 45 : cat === 'launcher' ? 420 : cat === 'explosive' ? 260 : 160;
    const len = dir.length();
    if (len < 1e-4) return;
    _p.copy(dir).multiplyScalar((-k * JUNK.recoil) / len);
    _imp.x = _p.x;
    _imp.y = _p.y;
    _imp.z = _p.z;
    _pt.x = at.x;
    _pt.y = at.y;
    _pt.z = at.z;
    b.applyImpulseAtPoint(_imp, _pt, true);
  }

  /** Muzzle count (agent state). */
  get barrels(): number {
    return this.all.length;
  }

  get active(): boolean {
    return this.host !== null;
  }
}
