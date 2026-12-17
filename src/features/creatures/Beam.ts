import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { addBeamCaster, type BeamCaster } from '../hero-struggle/registry';
import { CREATURES } from './config';
import { beamMaterials } from './material';

/** What a beam needs from its creature. */
export interface BeamOwner {
  readonly id: number;
  readonly center: THREE.Vector3;
  stagger: number;
  addStagger(amount: number, at: THREE.Vector3 | null, from: THREE.Vector3 | null): void;
  /** Reel back (lost a struggle). */
  reel(dirX: number, dirZ: number): void;
  readonly disposed: boolean;
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _e = new THREE.Vector3();
const COLOR = [1, 0.83, 0.54] as const;
let cylGeo: THREE.CylinderGeometry | null = null;

/**
 * C06 · the provoked "soft beam" of a Strider's lantern / a sky whale's mouth: 3 s at the attacker, D01 'beam' capsule
 * damage (planes, buildings, cars like H02), a hot spot where it lands. Registered with H10 as kind 'giant' (mash rate 7):
 * the hero's Nova Beam can lock with it in a struggle; losing makes the creature reel and adds 60 stagger.
 */
export class LanternBeam implements BeamCaster {
  readonly id: string;
  readonly kind = 'giant' as const;
  readonly body = new THREE.Vector3();
  readonly origin = new THREE.Vector3();
  readonly dir = new THREE.Vector3(0, 0, 1);
  readonly target = new THREE.Vector3();
  private t = 0;
  private len = 0;
  private tick = 0;
  private blastT = 0;
  private locked = false;
  private readonly lockP = new THREE.Vector3();
  readonly mesh = new THREE.Group();
  private readonly outer: THREE.Mesh;
  private readonly core: THREE.Mesh;
  private readonly remove: () => void;

  constructor(private readonly ctx: GameContext, readonly label: string, private readonly owner: BeamOwner) {
    this.id = `giant:${owner.id}`;
    cylGeo ??= new THREE.CylinderGeometry(1, 1, 1, 14, 1, true);
    const m = beamMaterials();
    this.outer = new THREE.Mesh(cylGeo, m.outer);
    this.core = new THREE.Mesh(cylGeo, m.core);
    this.outer.frustumCulled = this.core.frustumCulled = false;
    this.mesh.add(this.outer, this.core);
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'creatures';
    this.mesh.renderOrder = 5;
    ctx.engine.scene.add(this.mesh);
    this.remove = addBeamCaster(this);
  }

  /** Fire at a LOCAL point for the configured seconds. */
  fire(at: THREE.Vector3): void {
    this.target.copy(at);
    this.t = Math.max(this.t, CREATURES.beam.seconds);
    this.ctx.events.emit('creatures.beam', { position: this.origin, target: this.target });
  }

  stop(): void {
    this.t = 0;
    this.locked = false;
  }

  /** Fixed step: origin (LOCAL) from the creature's pose, damage ticks. */
  step(dt: number, origin: THREE.Vector3): void {
    this.origin.copy(origin);
    this.body.copy(this.owner.center);
    if (this.t <= 0) return;
    if (!this.locked) this.t -= dt;
    else this.t = Math.max(this.t, 0.3);
    const B = CREATURES.beam;
    const end = this.locked ? this.lockP : this.target;
    _v.subVectors(end, origin);
    const d = _v.length();
    if (d > 1) {
      _v.multiplyScalar(1 / d);
      this.dir.lerp(_v, this.locked ? 1 : Math.min(1, dt * 3)).normalize();
    }
    this.len = this.locked ? d : Math.min(B.reach, d + 60);
    this.tick -= dt;
    if (this.tick <= 0) {
      this.tick = 0.25;
      this.ctx.damage?.apply({
        position: this.origin, dir: this.dir, length: this.len, radius: B.radius, kind: 'beam', impulse: 40,
        damage: B.dps * 0.25, source: 'creatures.beam', sourceRef: this.owner,
      });
    }
    this.blastT -= dt;
    if (this.blastT <= 0 && !this.locked) {
      this.blastT = 0.7;
      _e.copy(this.origin).addScaledVector(this.dir, Math.min(this.len, d));
      const g = this.ctx.world.groundHeightAt(_e.x, _e.z);
      if (_e.y - g < 25) {
        _e.y = Math.max(_e.y, g);
        this.ctx.fx.blast?.({ position: _e, radius: 14, tier: 'small', source: 'creatures.beam', sourceRef: this.owner, damage: false, camera: false, chunks: false, fires: false });
      }
    }
    if (this.t <= 0) this.locked = false;
  }

  /** Per frame: the beam mesh. */
  frame(clock: number): void {
    const on = this.t > 0;
    this.mesh.visible = on;
    if (!on) return;
    const r = CREATURES.beam.radius * (1 + 0.12 * Math.sin(clock * 37) + 0.06 * Math.sin(clock * 91));
    const fade = Math.min(1, this.t * 3);
    _e.copy(this.origin).addScaledVector(this.dir, this.len / 2);
    this.mesh.position.copy(_e);
    this.mesh.quaternion.setFromUnitVectors(UP, this.dir);
    this.outer.scale.set(r * 1.7 * fade, this.len, r * 1.7 * fade);
    this.core.scale.set(r * 0.55 * fade, this.len, r * 0.55 * fade);
  }

  shift(dx: number, dz: number): void {
    this.origin.x -= dx;
    this.origin.z -= dz;
    this.target.x -= dx;
    this.target.z -= dz;
    this.lockP.x -= dx;
    this.lockP.z -= dz;
    this.body.x -= dx;
    this.body.z -= dz;
  }

  // ── H10 BeamCaster ──
  firing(): boolean {
    return this.t > 0;
  }
  radius(): number {
    return CREATURES.beam.radius;
  }
  power(): number {
    return 1;
  }
  length(): number {
    return this.len;
  }
  alive(): boolean {
    return !this.owner.disposed;
  }
  lock(p: THREE.Vector3 | null, linger?: number): void {
    if (p) {
      this.locked = true;
      this.lockP.copy(p);
      this.t = Math.max(this.t, 0.3);
    } else {
      this.locked = false;
      this.t = Math.max(this.t, linger ?? 0.5);
    }
  }
  color(): readonly number[] {
    return COLOR;
  }
  extend(sec: number): void {
    this.t = Math.max(this.t, sec);
  }
  mashRate(): number {
    return 7;
  }
  onLost(at: THREE.Vector3, dir: THREE.Vector3): void {
    this.stop();
    this.owner.reel(dir.x, dir.z);
    this.owner.addStagger(60, at, null);
  }
  finishable(): boolean {
    return this.owner.stagger >= 60;
  }

  dispose(): void {
    this.remove();
    this.mesh.removeFromParent();
  }
}
