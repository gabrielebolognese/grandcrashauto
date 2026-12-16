import * as THREE from 'three';
import { InstancedPool } from '../core/InstancedPool';
import { libMaterial } from '../core/materials';
import type { GameContext } from './contracts';
import { registerAgentCommand, type SpawnHandle } from './registry';

/**
 * Z03 · `?featuretest` checks for the draw audit and the instancing helper (owner 'test'):
 *   testdraws [n]                    n (50) identical separate meshes 12 m in front of the camera → `draws flags`
 *                                    shows "instance me … test"; `testdraws off` removes them
 *   testpool [n]                     n (5000) boxes in ONE InstancedPool (2 LOD bands + max distance) around the camera
 *   testpool promote [k] | demote | clear
 *                                    promote the k (10) nearest into real falling physics cubes (the test.cube
 *                                    spawnable), demote them back into the pool where they landed, or remove the pool
 * Owner: T1.
 */

type Spawn = (p: THREE.Vector3, v: THREE.Vector3 | null) => SpawnHandle | null;

let meshes: THREE.Mesh[] = [];
let shared: { geo: THREE.BufferGeometry; mat: THREE.Material } | null = null;
let pool: InstancedPool | null = null;
let poolGeo: THREE.BufferGeometry[] = [];
let promoted: SpawnHandle[] = [];

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

export function registerZ03Test(spawn: () => Spawn | null): void {
  registerAgentCommand('testdraws', (args, _raw, ctx) => testDraws(ctx, args[0] ?? ''), 'testdraws [n | off] · Z03 test: n (50) identical separate meshes in front of the camera, so "draws flags" shows an "instance me" flag naming the owner "test"', { feature: 'test' });
  registerAgentCommand('testpool', (args, _raw, ctx) => testPool(ctx, args, spawn()), 'testpool [n] | promote [k] | demote | clear · Z03 test: n (5000) boxes in one InstancedPool (1–3 draw calls), promote the k nearest into physics cubes, demote them back', { feature: 'test' });
}

function testDraws(ctx: GameContext, arg: string): string {
  for (const m of meshes) m.removeFromParent();
  meshes = [];
  if (arg === 'off' || arg === 'clear') return 'test meshes removed';
  const n = Math.max(1, Math.min(500, parseInt(arg || '50', 10) || 50));
  shared ??= { geo: new THREE.IcosahedronGeometry(0.5, 1), mat: new THREE.MeshStandardMaterial({ color: 0xff7a6b, roughness: 0.6 }) };
  const cam = ctx.engine.camera;
  const fwd = cam.getWorldDirection(new THREE.Vector3()).setY(0).normalize();
  const right = new THREE.Vector3().crossVectors(fwd, UP).normalize();
  const base = cam.getWorldPosition(new THREE.Vector3()).addScaledVector(fwd, 12);
  const side = Math.ceil(Math.sqrt(n));
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(shared.geo, shared.mat);
    m.name = `testdraws#${i}`;
    m.userData.owner = 'test';
    const gx = (i % side) - side / 2;
    const gy = Math.floor(i / side);
    m.position.copy(base).addScaledVector(right, gx * 1.3).setY(base.y - 1 + gy * 1.3);
    ctx.engine.scene.add(m);
    meshes.push(m);
  }
  return `${n} identical meshes (owner "test") 12 m ahead: "draws flags" → instance me · "xray" → red boxes · "testdraws off"`;
}

function testPool(ctx: GameContext, args: string[], spawn: Spawn | null): string {
  const w = (args[0] ?? '').toLowerCase();
  if (w === 'clear' || w === 'off') {
    clearPool();
    return 'test pool removed';
  }
  if (w === 'promote') {
    if (!pool) return 'error: no test pool ("testpool")';
    if (!spawn) return 'error: test feature not created';
    const k = Math.max(1, Math.min(100, parseInt(args[1] ?? '10', 10) || 10));
    const cam = ctx.engine.camera.getWorldPosition(new THREE.Vector3());
    let got = 0;
    for (let i = 0; i < k; i++) {
      const slot = pool.nearest(cam.x, cam.y, cam.z);
      if (slot < 0) break;
      if (!pool.promote(slot, _m)) break;
      _p.setFromMatrixPosition(_m);
      const h = spawn(_p.clone(), new THREE.Vector3((Math.random() - 0.5) * 4, 6 + Math.random() * 4, (Math.random() - 0.5) * 4));
      if (h) {
        promoted.push(h);
        got++;
      }
    }
    return `${got} instances promoted into physics cubes (they pop up and fall) · pool ${pool.count} · "testpool demote" puts them back`;
  }
  if (w === 'demote') {
    if (!pool) return 'error: no test pool';
    let n = 0;
    for (const h of promoted) {
      const p = h.position;
      if (p) {
        _m.compose(p, _q.identity(), _s.set(1, 1, 1));
        if (pool.demote(_m, _c.setHSL(Math.random(), 0.7, 0.6)) >= 0) n++;
      }
      h.despawn();
    }
    promoted = [];
    return `${n} cubes demoted back into the pool where they lie · pool ${pool.count}`;
  }
  // build
  clearPool();
  const n = Math.max(1, Math.min(20000, parseInt(w || '5000', 10) || 5000));
  const near = new THREE.IcosahedronGeometry(0.8, 1);
  const far = new THREE.BoxGeometry(1.2, 1.2, 1.2);
  poolGeo = [near, far];
  pool = new InstancedPool({ owner: 'test', name: 'testpool', geometry: near, material: libMaterial('ic.flat'), capacity: n, lods: [{ geometry: far, distance: 90 }], maxDistance: 1500, castShadow: true, colors: true, ctx });
  ctx.engine.scene.add(pool.object);
  const cam = ctx.engine.camera.getWorldPosition(new THREE.Vector3());
  const side = Math.ceil(Math.sqrt(n));
  const step = 4;
  for (let i = 0; i < n; i++) {
    const x = cam.x + ((i % side) - side / 2) * step;
    const z = cam.z + (Math.floor(i / side) - side / 2) * step;
    let y = 0;
    try {
      y = ctx.world.groundHeightAt(x, z);
    } catch {
      y = 0;
    }
    _m.compose(_p.set(x, y + 0.8, z), _q.setFromAxisAngle(UP, i * 0.7), _s.set(1, 1, 1));
    pool.add(_m, _c.setHSL((i * 0.618) % 1, 0.75, 0.6));
  }
  return `${pool.count} boxes in one InstancedPool around the camera (near band icosahedra < 90 m, far band boxes, none beyond 1.5 km): "draws" shows 1–3 draw calls for owner test · "testpool promote 10" · "testpool demote" · "testpool clear"`;
}

function clearPool(): void {
  for (const h of promoted) h.despawn();
  promoted = [];
  pool?.dispose();
  pool = null;
  for (const g of poolGeo) g.dispose();
  poolGeo = [];
}
