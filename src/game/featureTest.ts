import * as THREE from 'three';
import { leakWatch } from '../core/leakWatch';
import { BodyInterpolator, G, groups, RAPIER } from '../core/Physics';
import type { GameContext, PlayerMode } from './contracts';
import { defineFeatureConfig, registerFeature, type FeatureSystem } from './features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, registerSpawnable, type SpawnHandle } from './registry';
import { registerZ03Test } from './z03Test';

/**
 * Z00 · `?featuretest`: a tiny feature registered from core, so smoke scenarios (scripts/scenarios/z00.mjs) can prove
 * the plumbing end to end: a spawnable (test.cube: falling physics cubes, one instanced draw call), an action + HUD
 * chip, a config block, a place, a Codex entry, a command and an agent-state key. Z02: `testhitch busy [ms]` (one
 * deliberate busy frame inside this feature's update: perf hitches[0].top[0][0] === 'test') and `testhitch material`
 * (a never-seen material on a mesh in front of the camera: classified 'shader'). `?featuretest=dupes` also registers
 * deliberate duplicates (KeyQ twice in mode hero, slot r1 twice in mode car) to show the boot errors. Owner: T1.
 */
export function registerTestFeature(variant: string): void {
  const cfg = defineFeatureConfig('test', { size: 1.4, color: 0xff7a6b, spin: 5, max: 64 });
  let sys: TestCubes | null = null;
  registerFeature({ name: 'test', ids: ['Z00'], slot: 'postVehicle', order: 99, create: (ctx) => (sys = new TestCubes(ctx, cfg)) });
  registerSpawnable({
    id: 'test.cube', name: 'Test cube', icon: '🧊', group: 'Test', feature: 'test', footprint: 1, cost: { bodies: 1, draws: 0 },
    spawn: (at) => sys?.spawn(at.position, at.velocity ?? null) ?? null,
  });
  registerAgentState('test', () => ({ cubes: sys?.count ?? 0, pings: sys?.pings ?? 0 }));
  registerAgentCommand('testping', () => `pong (${sys?.pings ?? 0} pings)`, 'testping · Z00 test command', { feature: 'test' });
  registerAgentCommand('testhitch', (args) => sys?.hitch(args[0] ?? 'busy', Number(args[1])) ?? 'error: test feature not created', 'testhitch busy [ms] | material · Z02 test: one deliberate busy frame (default 80 ms) in the test feature, or a never-seen material on a mesh in front of the camera (a shader-compile hitch); read it with "perf hitches"', { feature: 'test' });
  registerPlace({ id: 'test.plaza', name: 'Test plaza', icon: '🧪', category: 'custom', feature: 'test', ax: 0, az: 0, blurb: 'Z00 test place' });
  registerCodex({
    id: 'core.featuretest', title: 'Feature test', pitch: 'The plug-in plumbing, end to end.', category: 'Debug', feature: 'test',
    controls: { pc: 'F9 ping', pad: '-', phone: 'TEST chip' }, actions: ['test.ping'], tryIt: 'spawn test.cube x5 sky',
  });
  registerZ03Test(() => (sys ? (p, v) => sys!.spawn(p, v) : null)); // Z03: testdraws / testpool
  registerLeakyTest();
  if (variant === 'dupes') registerTestDupes();
}

class TestCubes implements FeatureSystem {
  readonly name = 'test';
  count = 0;
  pings = 0;
  private mesh: THREE.InstancedMesh | null = null;
  /** Z02 test hitches: busy ms for the next update, the runtime-material mesh. */
  private busyMs = 0;
  private probe: THREE.Mesh | null = null;
  private probeN = 0;
  private cubes: { body: RAPIER.RigidBody; interp: BodyInterpolator; alive: boolean }[] = [];
  private obj = new THREE.Object3D();

  constructor(private ctx: GameContext, private cfg: { size: number; color: number; spin: number; max: number }) {
    ctx.input.registerAction('test.ping', { label: 'Test ping', keys: ['F9'], modes: 'all', touch: 'chip' });
    ctx.ui.addButton({ id: 'test.ping', slot: 'chip', label: 'TEST', icon: '🧪', modes: 'all', action: 'test.ping', priority: -10 });
  }

  init(): void {
    const s = this.cfg.size;
    const geo = new THREE.BoxGeometry(s, s, s);
    const mat = new THREE.MeshStandardMaterial({ color: this.cfg.color, roughness: 0.45, metalness: 0.1, emissive: 0x401010 });
    const mesh = new THREE.InstancedMesh(geo, mat, Math.max(8, Math.floor(this.cfg.max)));
    mesh.count = 0;
    mesh.castShadow = true;
    mesh.frustumCulled = false; // instances move anywhere; one tiny draw call
    mesh.userData.noOriginShift = true; // matrices come from the (already shifted) bodies
    mesh.name = 'featuretest-cubes';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
  }

  spawn(p: THREE.Vector3, v: THREE.Vector3 | null): SpawnHandle | null {
    const { physics } = this.ctx;
    if (!this.mesh || !physics.world) return null;
    if (this.cubes.length >= this.mesh.instanceMatrix.count) this.removeAt(0); // recycle the oldest
    const h = this.cfg.size / 2;
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(p.x, p.y + h, p.z)
        .setLinvel(v?.x ?? 0, v?.y ?? 0, v?.z ?? 0)
        .setAngvel({ x: (Math.random() - 0.5) * this.cfg.spin, y: (Math.random() - 0.5) * this.cfg.spin, z: (Math.random() - 0.5) * this.cfg.spin }),
    );
    const col = physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(h, h, h).setDensity(120).setFriction(0.8).setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.PLANE)),
      body,
    );
    physics.tag(col, { kind: 'debris', material: 'plastic' });
    const interp = new BodyInterpolator();
    interp.reset(body);
    const rec = { body, interp, alive: true };
    this.cubes.push(rec);
    this.count = this.cubes.length;
    return {
      get alive() {
        return rec.alive;
      },
      get position() {
        if (!rec.alive) return null;
        const t = rec.body.translation();
        return new THREE.Vector3(t.x, t.y, t.z);
      },
      despawn: () => {
        const i = this.cubes.indexOf(rec);
        if (i >= 0) this.removeAt(i);
      },
    };
  }

  private removeAt(i: number): void {
    const [c] = this.cubes.splice(i, 1);
    c.alive = false;
    this.ctx.physics.removeBody(c.body);
    this.count = this.cubes.length;
  }

  postStep(): void {
    for (const c of this.cubes) c.interp.capture(c.body);
  }

  /** Z02: arm a deliberate hitch (busy loop next update) or compile a brand-new material now. */
  hitch(kind: string, ms: number): string {
    if (kind === 'material') {
      const cam = this.ctx.engine.camera;
      if (!this.probe) {
        this.probe = new THREE.Mesh(new THREE.SphereGeometry(0.6, 24, 16));
        this.probe.name = 'featuretest-probe';
        this.probe.userData.noOriginShift = true;
        this.ctx.engine.scene.add(this.probe);
      }
      const n = ++this.probeN;
      const mat = new THREE.MeshPhysicalMaterial({ color: 0x5cc8d6, roughness: 0.2, clearcoat: 1, sheen: 1, iridescence: 1 }); // (no transmission: that adds a whole extra scene pass)
      mat.name = `featuretest.probe${n}`;
      mat.defines = { Z02_PROBE: n }; // a new define = a program nobody compiled yet
      mat.customProgramCacheKey = () => `z02probe${n}`;
      const old = this.probe.material as THREE.Material;
      this.probe.material = mat;
      if (old && old !== mat) old.dispose();
      cam.getWorldDirection(this.probe.position).multiplyScalar(6).add(cam.position);
      this.probe.visible = true;
      return `new material #${n} 6 m in front of the camera: its program compiles on the next frame ("perf hitches" → kind shader)`;
    }
    this.busyMs = Number.isFinite(ms) && ms > 0 ? Math.min(2000, ms) : 80;
    return `the next update of feature "test" busy-loops ${this.busyMs} ms ("perf hitches" → top[0] = test)`;
  }

  update(_dt: number, alpha: number): void {
    if (this.busyMs > 0) {
      const t = performance.now();
      while (performance.now() - t < this.busyMs) {
        /* Z02: deliberate hitch */
      }
      this.busyMs = 0;
    }
    if (this.ctx.input.pressed('test.ping')) {
      this.pings++;
      this.ctx.events.emit('toast', { text: `🧪 ping ${this.pings}`, ms: 900 });
    }
    const m = this.mesh;
    if (!m) return;
    for (let i = 0; i < this.cubes.length; i++) {
      this.cubes[i].interp.apply(this.obj, alpha);
      this.obj.updateMatrix();
      m.setMatrixAt(i, this.obj.matrix);
    }
    m.count = this.cubes.length;
    m.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    while (this.cubes.length) this.removeAt(0);
    if (this.probe) {
      this.probe.removeFromParent();
      this.probe.geometry.dispose();
      (this.probe.material as THREE.Material).dispose();
      this.probe = null;
    }
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh = null;
    }
  }
}

/** Deliberate duplicates (?featuretest=dupes): both owners must show on the debug overlay. */
function registerTestDupes(): void {
  registerFeature({
    name: 'dupes', slot: 'fx',
    create: (ctx) => {
      const hero = 'hero' as PlayerMode;
      ctx.input.registerAction('test.slam', { label: 'Test slam', keys: ['KeyQ'], modes: [hero] });
      ctx.input.registerAction('dupe.slam', { label: 'Dupe slam', keys: ['KeyQ'], modes: [hero] });
      ctx.ui.addButton({ id: 'test.r1', slot: 'r1', label: 'A', icon: '🅰', modes: ['car'] });
      ctx.ui.addButton({ id: 'dupe.r1', slot: 'r1', label: 'B', icon: '🅱', modes: ['car'] });
      return { name: 'dupes', init() {} };
    },
  });
}

/**
 * Z08 acceptance: a DELIBERATE leak (`spawn test.leaky`, ?featuretest only). Each blob subscribes to 'explosion' and
 * never unsubscribes: despawn / cleanup remove its mesh, but the handler keeps the blob reachable, so
 * `node scripts/perf/leak.mjs --mode spawn --leaky` must FAIL with events.count() growth and leakWatch survivors
 * labelled 'test.leaky'. Geometry / material are shared (only handlers + heap + survivors grow).
 */
function registerLeakyTest(): void {
  let geo: THREE.SphereGeometry | null = null;
  let mat: THREE.MeshStandardMaterial | null = null;
  const live = new Set<{ mesh: THREE.Mesh; alive: boolean; despawn(): void }>();
  let listening = false;
  registerSpawnable({
    id: 'test.leaky', name: 'Leaky blob (Z08 test)', icon: '🫧', group: 'Test', feature: 'test', footprint: 1,
    spawn: (at, ctx) => {
      if (!listening) {
        listening = true;
        ctx.events.on('physicsBudget.cleanup', () => {
          for (const b of [...live]) b.despawn();
        });
      }
      geo ??= new THREE.SphereGeometry(0.6, 12, 8);
      mat ??= new THREE.MeshStandardMaterial({ color: 0x9ee0c8, roughness: 0.3 });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(at.position).y += 0.6;
      mesh.name = 'test.leaky';
      ctx.engine.scene.add(mesh);
      const blob = {
        mesh,
        alive: true,
        hits: 0,
        get position() {
          return this.alive ? this.mesh.position : null;
        },
        despawn() {
          if (!this.alive) return;
          this.alive = false;
          this.mesh.removeFromParent();
          live.delete(this);
          leakWatch.released(this);
        },
      };
      leakWatch.track(blob, 'test.leaky');
      ctx.events.on('explosion', () => {
        blob.hits++; // THE LEAK: never unsubscribed, keeps the blob (and its mesh) alive forever
      });
      live.add(blob);
      return blob;
    },
  });
}
