/**
 * TEMPLATE of a part-4 feature (Z00). Copy this folder to `src/features/<name>/` (no leading "_"), set NAME, reload:
 * the game finds it by itself (src/game/loadFeatures.ts), nothing to edit outside your folder. As-is it registers a
 * feature "demo" with a spawnable glowing orb (spawn demo.orb x5 sky), a key, a HUD chip, a config block, a Codex
 * entry, a command and an agent-state key. Keep index.ts light: import heavy code lazily inside create() / init().
 * Rules (docs/SPEC-PART4.md §4, CLAUDE.md): ids `<feature>.<thing>`, read CONFIG at use time, no per-frame allocations,
 * instancing for repeated things, respect ctx.quality and 'originShift', dispose what you create, no runtime lights.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { defineFeatureConfig, registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable, type SpawnHandle } from '../../game/registry';

const NAME = 'demo';

// 1 · Live config: CONFIG.features.demo (sliders in the ?debug panel). Read it at use time, never copy values out.
const CFG = defineFeatureConfig(NAME, { radius: 1.2, color: 0x9ee0c8, lifeS: 12 });

// 2 · Events: declare yours by module augmentation (never edit src/core/events.ts). Payload clash = tsc error.
declare module '../../core/events' {
  interface GameEvents {
    'demo.spawned': { position: THREE.Vector3 };
  }
}
// 3 · A new controllable? Add its mode:  declare module '../../game/contracts' { interface PlayerModes { demo: true } }
// 4 · Public API for other features (ctx.features.demo), typed (an interface, so a copy of this file still compiles):
//   declare module '../../game/features' { interface FeatureMap { demo: DemoApi } }

class DemoSystem implements FeatureSystem {
  readonly name = NAME;
  private orbs: { mesh: THREE.Mesh; t: number }[] = [];
  private geo: THREE.SphereGeometry | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;

  constructor(private ctx: GameContext) {
    // 5 · Input: a key / pad button bound twice in one mode is a boot error (debug overlay, both owners).
    ctx.input.registerAction(`${NAME}.poke`, { label: 'Demo poke', keys: ['F10'], modes: 'all', touch: 'chip' });
    // 6 · HUD: fixed slots (r1..r6, fire, alt, weapon, god, map are one per mode; chip / context are queues).
    ctx.ui.addButton({ id: `${NAME}.poke`, slot: 'chip', label: 'Poke', icon: '✨', modes: 'all', action: `${NAME}.poke` });
  }

  init(): void {
    this.geo = new THREE.SphereGeometry(1, 16, 12);
    this.mat = new THREE.MeshStandardMaterial({ color: CFG.color, emissive: CFG.color, emissiveIntensity: 0.6 });
  }

  spawn(at: THREE.Vector3): SpawnHandle | null {
    if (!this.geo || !this.mat || this.orbs.length >= 32) return null; // budget: refuse instead of tanking the frame
    const mesh = new THREE.Mesh(this.geo, this.mat); // real features: ONE InstancedMesh for all of them
    mesh.position.copy(at).setY(at.y + CFG.radius);
    mesh.scale.setScalar(CFG.radius);
    this.ctx.engine.scene.add(mesh); // top-level scene children are moved by the floating origin for you
    const orb = { mesh, t: 0 };
    this.orbs.push(orb);
    this.ctx.events.emit('demo.spawned', { position: mesh.position });
    return { get alive() { return !!mesh.parent; }, get position() { return mesh.parent ? mesh.position : null; }, despawn: () => (orb.t = Infinity) };
  }

  update(dt: number): void {
    if (this.ctx.input.pressed(`${NAME}.poke`)) this.ctx.events.emit('toast', { text: '✨ poke' });
    for (let i = this.orbs.length - 1; i >= 0; i--) {
      const o = this.orbs[i];
      if ((o.t += dt) < CFG.lifeS) continue;
      o.mesh.removeFromParent();
      this.orbs.splice(i, 1);
    }
  }

  dispose(): void {
    for (const o of this.orbs) o.mesh.removeFromParent();
    this.orbs.length = 0;
    this.geo?.dispose();
    this.mat?.dispose();
  }
}

let sys: DemoSystem | null = null;
registerFeature({ name: NAME, ids: [], slot: 'fx', create: (ctx) => (sys = new DemoSystem(ctx)) });

// 7 · God menu + video maker: Spawn / Codex entries, a gca command, a key in gca.json().features.
registerSpawnable({ id: `${NAME}.orb`, name: 'Demo orb', icon: '✨', group: 'Demo', feature: NAME, footprint: 1.5, spawn: (at) => sys?.spawn(at.position) ?? null });
registerCodex({
  id: 'core.demo', title: 'Demo orbs', pitch: 'The feature template, alive.', category: 'Debug', feature: NAME,
  controls: { pc: 'F10 poke', pad: '-', phone: '✨ chip' }, actions: [`${NAME}.poke`], tryIt: `spawn ${NAME}.orb x8 sky`,
});
registerAgentCommand('demo', () => `${sys ? 'demo alive' : 'demo not created'}`, 'demo · the template feature says hi', { feature: NAME });
registerAgentState(NAME, () => ({ alive: !!sys }));
