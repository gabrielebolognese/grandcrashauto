import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { Appearance } from '../../npc/appearance';
import { CZ } from './config';
import type { Preview } from './Preview';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const PAINTS = [0x5cc8d6, 0xffe39a, 0xff7a6b, 0x9ee0c8, 0xb8a6e8];

/**
 * C02 · CRASH TEST (purely cosmetic): the panel hides, time drops to 0.3, a hatchback (the car factory's instancing
 * geometry, one mesh) rolls in from the side at 45 km/h, hits the character at the knees: a C03 ragdoll takes the
 * car's velocity + a lift and a hood-roll spin (cape streaming: it reads the body's speed), the camera follows it for
 * 3 s, then everything snaps back to the editor pose. +1 draw call while it runs.
 */
export class CrashTest {
  active = false;
  private car: THREE.Mesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private readonly paint = { value: new THREE.Color() };
  private readonly carPos = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private speed = 0;
  private hit = false;
  private ragId = -1;
  private flyT = 0;
  private fallV = new THREE.Vector3();
  private readonly body = new THREE.Vector3();
  private readonly shot = { eye: new THREE.Vector3(), target: new THREE.Vector3(), fov: 50 };
  private paintI = 0;
  private yaw0 = 0;
  private readonly pos0 = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  /** Build the car mesh (shared factory geometry: never disposed here) and warm its program in the background. */
  ensureCar(): THREE.Mesh {
    if (this.car) return this.car;
    const geo = this.ctx.cars?.instancingGeometry?.('hatch') ?? null;
    const g = geo ?? new THREE.BoxGeometry(1.8, 1.4, 4.0).translate(0, 0.7, 0);
    const hasMask = !!g.getAttribute('paintMask');
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.25, vertexColors: !!g.getAttribute('color') });
    if (hasMask) {
      mat.onBeforeCompile = (sh) => {
        sh.uniforms.uCzPaint = this.paint;
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nattribute float paintMask;\nvarying float vCzMask;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCzMask = paintMask;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nuniform vec3 uCzPaint;\nvarying float vCzMask;')
          .replace(
            '#include <color_fragment>',
            '#include <color_fragment>\nif (vCzMask > 0.75) diffuseColor.rgb = uCzPaint;\nelse if (abs(vCzMask - 0.5) < 0.12) diffuseColor.rgb = vec3(0.05, 0.07, 0.1);',
          );
      };
      mat.customProgramCacheKey = () => 'customizer-crashcar';
    } else mat.color.setHex(0x5cc8d6);
    this.mat = mat;
    const car = new THREE.Mesh(g, mat);
    car.name = 'customizer.crashcar';
    car.castShadow = true;
    car.receiveShadow = true;
    car.visible = false;
    car.userData.perfOwner = 'customizer';
    car.userData.noOriginShift = true; // positioned every frame from LOCAL data we shift ourselves
    this.ctx.engine.scene.add(car);
    this.car = car;
    try {
      warmMaterials(this.ctx, [{ material: mat, shadow: true, geometry: g }]);
    } catch {
      /* warm-up is an optimisation */
    }
    return car;
  }

  /** Start: the car comes in from the camera's left, side-on to the lens. */
  start(pv: Preview): boolean {
    const h = pv.handle;
    if (this.active || !h?.alive) return false;
    const car = this.ensureCar();
    // across the view: from the camera's left to its right
    const fx = Math.sin(pv.camYaw), fz = Math.cos(pv.camYaw);
    this.dir.set(-fz, 0, fx); // camera right
    this.carPos.copy(pv.pos).addScaledVector(this.dir, -CZ.crashRunUp); // a hovering preview gets a flying test car
    this.speed = CZ.crashSpeed;
    this.hit = false;
    this.ragId = -1;
    this.flyT = 0;
    this.yaw0 = pv.yaw;
    this.pos0.copy(pv.pos);
    this.paint.value.setHex(PAINTS[this.paintI++ % PAINTS.length]);
    car.visible = true;
    this.place(car);
    // the character faces the lens, a little toward the car (sees it coming)
    pv.yaw = pv.camYaw + Math.PI - 0.5;
    pv.spinning = false;
    pv.play('cower');
    this.active = true;
    this.ctx.game.holdTimeScale('customizer', CZ.crashSlow);
    // wide side-on shot first
    this.shot.eye.copy(pv.pos).addScaledVector(_v.set(fx, 0, fz), -7.5).addScaledVector(this.dir, -1.5);
    this.shot.eye.y += 1.6;
    this.shot.target.copy(pv.pos).addScaledVector(this.dir, 1.5);
    this.shot.target.y += 0.9;
    this.shot.fov = 52;
    pv.shot = this.shot;
    return true;
  }

  private place(car: THREE.Mesh): void {
    _q.setFromAxisAngle(UP, Math.atan2(this.dir.x, this.dir.z));
    _m.compose(this.carPos, _q, _s);
    car.matrixAutoUpdate = false;
    car.matrix.copy(_m);
    car.matrixWorldNeedsUpdate = true;
  }

  /** Game-time step (the world is at 0.3). Returns false when finished. */
  update(dt: number, realDt: number, pv: Preview, look: Appearance): boolean {
    if (!this.active || !this.car) return false;
    // the car: rolls in, brakes hard after the hit
    if (this.hit) this.speed = Math.max(0, this.speed - 9 * dt);
    this.carPos.addScaledVector(this.dir, this.speed * dt);
    this.place(this.car);
    const h = pv.handle;
    if (!this.hit) {
      _v.subVectors(pv.pos, this.carPos);
      const along = _v.dot(this.dir);
      if (along <= 2.05) this.impact(pv, look);
      return true;
    }
    // flying: follow the body
    this.flyT += realDt;
    const rd = this.ctx.ragdolls;
    let have = false;
    if (this.ragId >= 0 && rd) have = !!rd.pelvisOf(this.ragId, this.body);
    if (!have && h) {
      // fallback (no ragdolls): the preview itself flies a parabola, flailing
      this.fallV.y -= 9.81 * dt;
      _p.copy(this.fallV).multiplyScalar(dt);
      pv.pos.add(_p);
      const g = this.groundAt(pv.pos.x, pv.pos.z);
      if (Number.isFinite(g) && pv.pos.y < g) {
        pv.pos.y = g;
        this.fallV.set(0, 0, 0);
        pv.play('lieBack');
      }
      this.body.copy(pv.pos).setY(pv.pos.y + 0.9);
    }
    // camera: a low chase beside the body, drifting with it
    const fx = Math.sin(pv.camYaw), fz = Math.cos(pv.camYaw);
    _p.set(-fx, 0, -fz);
    this.shot.target.lerp(this.body, Math.min(1, realDt * 6));
    _v.copy(this.body).addScaledVector(_p, 6.5).addScaledVector(this.dir, -2.5);
    _v.y = Math.max(this.body.y + 1.2, this.body.y + 2.2 - this.flyT * 0.3);
    this.shot.eye.lerp(_v, Math.min(1, realDt * 3));
    this.shot.fov = 48 - Math.min(10, this.flyT * 4);
    return this.flyT < CZ.crashFollow;
  }

  private groundAt(x: number, z: number): number {
    try {
      return this.ctx.world.groundHeightAt(x, z);
    } catch {
      return NaN;
    }
  }

  private impact(pv: Preview, look: Appearance): void {
    this.hit = true;
    const h = pv.handle;
    const rd = this.ctx.ragdolls;
    const v = this.speed * 1.12;
    _p.copy(pv.pos);
    _p.y += 0.5 * look.scale;
    this.ctx.events.emit('npcHit', { position: _p.clone(), speed: this.speed * 2 });
    this.ctx.game.slowMo(0.15, 0.7);
    if (rd && h?.alive) {
      _q.setFromAxisAngle(UP, pv.yaw);
      _m.compose(pv.pos, _q, _s);
      // hood roll: knees knocked along the car, the head swings back over the bonnet (spin = dir × up)
      _v.crossVectors(this.dir, UP).multiplyScalar(7);
      this.ragId = rd.launch({
        look,
        from: { matrix: _m, clip: 'cower', t: 0.4 },
        velocity: { x: this.dir.x * v, y: CZ.crashLift, z: this.dir.z * v },
        spin: { x: _v.x, y: (Math.random() - 0.5) * 3, z: _v.z },
        hit: { point: { x: _p.x, y: _p.y, z: _p.z } },
        owner: { kind: 'char', lieTime: Infinity },
        source: 'car',
        conscious: true,
      });
    }
    if (this.ragId >= 0) pv.handle!.visible = false;
    else {
      this.fallV.set(this.dir.x * v, CZ.crashLift, this.dir.z * v);
      pv.play('flail');
    }
  }

  /** Back to the editor pose (body released, car hidden). */
  end(pv: Preview): void {
    if (!this.active) return;
    this.active = false;
    if (this.ragId >= 0) this.ctx.ragdolls?.release(this.ragId);
    this.ragId = -1;
    if (this.car) this.car.visible = false;
    pv.shot = null;
    pv.yaw = this.yaw0;
    pv.pos.copy(this.pos0);
    pv.play(pv.air ? 'hover' : 'idle');
    if (pv.handle) pv.handle.visible = true;
  }

  shift(dx: number, dz: number): void {
    this.carPos.x -= dx;
    this.carPos.z -= dz;
    this.body.x -= dx;
    this.body.z -= dz;
    this.pos0.x -= dx;
    this.pos0.z -= dz;
    this.shot.eye.x -= dx;
    this.shot.eye.z -= dz;
    this.shot.target.x -= dx;
    this.shot.target.z -= dz;
  }

  dispose(): void {
    if (this.ragId >= 0) this.ctx.ragdolls?.release(this.ragId);
    this.ragId = -1;
    this.active = false;
    if (this.car) {
      this.car.removeFromParent();
      if (this.car.geometry.type === 'BoxGeometry') this.car.geometry.dispose();
    }
    this.mat?.dispose();
    this.car = null;
    this.mat = null;
  }
}
