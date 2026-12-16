import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { acquireNpcSkin, releaseNpcSkin, type NpcSkin } from '../../npc/skin';
import { CharacterPool } from './CharacterPool';
import { CharDirector } from './director';
import type { NpcUniforms } from '../../npc/material';
import type { CharacterHandle, CharacterShell, CharacterSpec, CharacterStats, DefaultLookKind, ICharacters } from './types';
import { cloneLook, type Appearance } from '../../npc/appearance';

const EMPTY_STATS: CharacterStats = { live: 0, rows: 0, frozenRows: 0, instances: 0, drawn: [0, 0, 0], drawCalls: 0, uploadBytes: 0 };

/**
 * C01 · the character system (feature 'characters', slot postCamera): owns the shared skin reference, the
 * CharacterPool (≤ 4 draw calls, 0 when empty), the `char` director, blast reactions (rubberneck + soot) and the
 * public API `ctx.characters`. The pool is created lazily so features that init earlier can already create people.
 */
export class CharactersSystem implements ICharacters {
  readonly name = 'characters';
  private skin: NpcSkin | null = null;
  private poolRef: CharacterPool | null = null;
  private directorRef: CharDirector | null = null;
  private offs: (() => void)[] = [];
  private impactT = 0;
  /** C02 default looks (null = their own). */
  private looks: Record<DefaultLookKind, Appearance | null> = { player: null, hero: null };

  constructor(private ctx: GameContext) {}

  /** Create the pool on first use (idempotent). */
  private ensure(): CharacterPool {
    if (this.poolRef) return this.poolRef;
    this.skin = acquireNpcSkin(this.ctx.quality.isMobile);
    const pool = new CharacterPool(this.ctx, this.skin);
    this.ctx.engine.scene.add(pool.root);
    this.poolRef = pool;
    this.directorRef = new CharDirector(this.ctx, pool);
    return pool;
  }

  get pool(): CharacterPool {
    return this.ensure();
  }
  get director(): CharDirector {
    this.ensure();
    return this.directorRef!;
  }

  init(): void {
    this.ensure();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.blast(e.position, e.radius)),
      ev.on('planeExplosion', (e) => !e.replay && this.blast(e.position, e.radius)),
      ev.on('planeImpact', (e) => {
        if (e.replay || e.outcome === 'landing' || this.impactT > 0) return;
        this.impactT = 0.3;
        this.blast(e.position, Math.min(40, Math.max(10, 8 + Math.sqrt(Math.max(0, e.energy)) / 800)));
      }),
      ev.on('originShift', (e) => {
        this.poolRef?.onOriginShift(e.delta.x, e.delta.z);
        this.directorRef?.onOriginShift(e.delta.x, e.delta.z);
      }),
      ev.on('qualityChanged', () => this.poolRef?.applyQuality()),
    );
  }

  private blast(pos: THREE.Vector3, radius: number): void {
    if (!this.poolRef) return;
    this.poolRef.blast(pos, radius);
    this.directorRef?.onBlast(pos, radius);
  }

  update(dt: number): void {
    const pool = this.poolRef;
    if (!pool) return;
    this.impactT -= dt;
    this.directorRef?.update(dt);
    pool.update(dt, this.ctx.engine.realDt);
  }

  // ───────────── ICharacters ─────────────
  create(spec?: CharacterSpec): CharacterHandle {
    return this.ensure().create(spec);
  }
  acquireRow(frozen = false): number {
    this.ensure();
    return this.skin!.live.acquire(frozen);
  }
  releaseRow(row: number): void {
    this.skin?.live.release(row);
  }
  writeRow(row: number, world: readonly THREE.Matrix4[]): void {
    this.skin?.live.write(row, world);
  }
  xray(center: THREE.Vector3, radius: number, seconds: number): void {
    this.poolRef?.xray(center, radius, seconds);
  }
  get stats(): CharacterStats {
    return this.poolRef?.stats ?? EMPTY_STATS;
  }
  shell(material: THREE.Material): CharacterShell {
    return this.ensure().addShell(material);
  }
  skinGeometry(): THREE.BufferGeometry {
    return this.ensure().geometry0;
  }
  snapshot(target: CharacterHandle, row: number, m16: Float32Array, a20: Float32Array): boolean {
    return this.poolRef ? this.poolRef.snapshot(target, row, m16, a20) : false;
  }
  setDefaultLook(kind: DefaultLookKind, look: Appearance | null): void {
    this.looks[kind] = look ? cloneLook(look) : null;
    this.ctx.events.emit('characters.look', { kind });
  }
  defaultLook(kind: DefaultLookKind): Appearance | null {
    const l = this.looks[kind];
    return l ? cloneLook(l) : null;
  }
  get uniforms(): NpcUniforms | undefined {
    this.ensure();
    return this.skin?.uniforms;
  }

  /** `char …` video-maker command. */
  command(args: string[]): string {
    return this.director.run(args);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.directorRef?.clear();
    this.poolRef?.dispose();
    this.poolRef = null;
    this.directorRef = null;
    if (this.skin) releaseNpcSkin();
    this.skin = null;
    if (this.ctx.characters === this) this.ctx.characters = undefined;
  }
}
