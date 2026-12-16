import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { isJet } from '../../plane/types';
import type { WeaponHost, WeaponMount } from './types';

/**
 * X01's own host providers: the player's car, the flown plane, and the player on foot (walker on the ground or
 * falling). Hero (H-series), heli (P05), truck (V03), ship (SH02) register theirs with registerHostProvider.
 * Each provider returns ONE cached host object (no allocation per frame) or null when that controllable can't fire.
 * Mount naming: `gun*` = guns (alternate), `pod*` = launchers (alternate), `belly` = drops.
 */

const mount = (name: string, x: number, y: number, z: number): WeaponMount => ({ name, local: new THREE.Vector3(x, y, z), dir: new THREE.Vector3(0, 0, 1) });

export function carHostProvider(ctx: GameContext): () => WeaponHost | null {
  const host: WeaponHost = {
    id: 'player.car', kind: 'car', team: 'player', object: new THREE.Object3D(), aim: 'hybrid',
    // pod..pod4 = the roof rack's four tubes (X02 moves them onto the rack while it is up)
    mounts: [mount('pod', 0, 1.5, 0.2), mount('pod2', 0, 1.5, 0.2), mount('pod3', 0, 1.5, 0.2), mount('pod4', 0, 1.5, 0.2), mount('gunL', 0.5, 0.9, 1.9), mount('gunR', -0.5, 0.9, 1.9), mount('belly', 0, 0.35, -2.3)],
    velocity: (out) => out.copy(ctx.vehicle.state.velocity),
    excludeBody: null,
  };
  return () => {
    const v = ctx.vehicle;
    if (ctx.game.mode !== 'car' || !v.active || !v.object || v.state.exploded) return null;
    host.object = v.object;
    host.excludeBody = v.chassis;
    return host;
  };
}

export function planeHostProvider(ctx: GameContext): () => WeaponHost | null {
  const host: WeaponHost = {
    id: 'player.plane', kind: 'plane', team: 'player', object: new THREE.Object3D(), aim: 'boresight',
    mounts: [mount('gunL', 6, -0.3, 1), mount('gunR', -6, -0.3, 1), mount('podL', 4, -0.8, 0), mount('podR', -4, -0.8, 0), mount('belly', 0, -2, 0)],
    velocity: (out) => out.copy(ctx.planes.state.velocity),
    excludeBody: null,
  };
  let sizedFor: unknown = null;
  const civil = host.mounts;
  return () => {
    const p = ctx.planes;
    if (ctx.game.mode !== 'plane' || ctx.walker.active || !p.active || p.crashed || !p.visual) return null;
    const vis = p.visual;
    // P03: a fighter jet is its own host kind (cannon, heat-seekers, pods, bombs: the 'jet' loadout)
    host.kind = isJet(p.currentType ?? null) ? 'jet' : 'plane';
    if (sizedFor !== vis) {
      sizedFor = vis;
      const hp = vis.hardpoints;
      if (hp && hp.length) {
        // P01 jets: the real hardpoints (cannon `gun`, rails / pylons `pod*`, bomb stations `belly*`)
        host.mounts = hp.map((m) => ({ ...mount(m.name, m.local.x, m.local.y, m.local.z), store: m.store }));
      } else {
        // civil planes: guns at the wingtips, launchers mid-wing, drops under the belly
        if (host.mounts !== civil) host.mounts = civil;
        const s = vis.dims.span, h = vis.dims.height;
        host.mounts[0].local.set(s * 0.42, -h * 0.08, 0.5);
        host.mounts[1].local.set(-s * 0.42, -h * 0.08, 0.5);
        host.mounts[2].local.set(s * 0.24, -h * 0.2, 0);
        host.mounts[3].local.set(-s * 0.24, -h * 0.2, 0);
        host.mounts[4].local.set(0, -h * 0.32, 0);
      }
    }
    host.object = vis.root;
    host.excludeBody = p.currentTracked?.body ?? null;
    return host;
  };
}

/** On foot (ground / falling): a proxy object at the eye, facing the camera; the gun is in the right hand. */
export function footHostProvider(ctx: GameContext): () => WeaponHost | null {
  const proxy = new THREE.Object3D();
  const vel = new THREE.Vector3();
  const last = new THREE.Vector3();
  let lastT = -1;
  const flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
  const host: WeaponHost = {
    id: 'player.foot', kind: 'foot', team: 'player', object: proxy, aim: 'camera',
    mounts: [mount('gun', -0.32, -0.3, 0.55), mount('pod', -0.3, -0.18, 0.4)],
    velocity: (out) => out.copy(vel),
    excludeBody: null,
  };
  return () => {
    const w = ctx.walker;
    // mode 'foot' (become foot) or the walker out of a plane (cabin walking has no weapons)
    const mode = ctx.game.mode as string;
    if ((mode !== 'foot' && mode !== 'plane') || !w.active || (w.mode !== 'ground' && w.mode !== 'fall')) return null;
    const f = w.focus;
    if (!f) return null;
    const cam = ctx.engine.camera;
    // first person: the eye is the camera; third person: the character's chest, facing where the camera looks
    if (w.firstPerson) proxy.position.copy(cam.position);
    else proxy.position.set(f.x, f.y + 1.35, f.z);
    proxy.quaternion.copy(cam.quaternion).multiply(flip);
    proxy.updateMatrixWorld(true);
    const wv = (w as { worldVelocity?: THREE.Vector3 }).worldVelocity;
    const now = ctx.engine.time;
    if (wv) vel.copy(wv);
    else if (lastT >= 0 && now > lastT) vel.copy(f).sub(last).multiplyScalar(1 / Math.max(1e-3, now - lastT));
    if (vel.lengthSq() > 10000) vel.setScalar(0);
    last.copy(f);
    lastT = now;
    return host;
  };
}
