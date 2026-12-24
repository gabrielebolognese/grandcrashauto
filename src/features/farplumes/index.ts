/**
 * F10 · Visible from 10 km: the feature face of the far plumes (src/fx/FarPlumes.ts, owned by Fx so F01 / F09 / any
 * module can call `ctx.fx.plume` even with ?no=farplumes). This folder feeds it from other lanes' events (D02 / D03
 * collapses → dust, F04 meteors → dust / smoke / steam / mushroom, D05 wildfires → columns over burning areas), and
 * adds the god-menu "Clear smoke plumes", the `plume` / `plumes` commands, gca.json().features.farplumes and the Codex.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { len2 } from '../../core/math';
import { PLUME_KINDS, PLUMES, type FarPlumes, type PlumeKind } from '../../fx/FarPlumes';

const NAME = 'farplumes';
const _p = new THREE.Vector3();

let gctx: GameContext | null = null;

function far(ctx: GameContext): FarPlumes | null {
  return (ctx.fx as unknown as { farPlumes?: FarPlumes | null }).farPlumes ?? null;
}

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

class FarPlumesFeature implements FeatureSystem {
  readonly name = NAME;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    gctx = ctx;
  }

  init(): void {
    const { ctx } = this;
    const ev = ctx.events;
    const plume = (pos: THREE.Vector3, kind: PlumeKind, height: number, width: number, life: number, glow: number, source: string) => {
      if (!ctx.fx.plume || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
      _p.set(pos.x, groundAt(ctx, pos.x, pos.z), pos.z);
      if (kind === 'steam') _p.y = pos.y;
      ctx.fx.plume({ position: _p, kind, height, width, life, glow, source });
    };
    this.offs.push(
      // D02: a city building came down → its dust stands over the skyline
      ev.on('citydamage.collapse', (e) => {
        if (e.height < 15) return;
        plume(e.position, 'dust', Math.max(100, Math.min(600, e.height * 2.2)), Math.max(220, Math.min(900, e.height * 4)), 200, 0, 'citydamage');
      }),
      // D03: towers, titan trees, megastructures, bridges
      ev.on('collapse.fall', (e) => {
        if (e.height < 25) return;
        plume(e.position, 'dust', Math.max(100, Math.min(650, e.height * 1.6)), Math.max(220, Math.min(950, e.height * 3)), 200, 0, 'collapse');
      }),
      // F04 meteors
      ev.on('meteorImpact', (e) => {
        if (e.fragment && e.size !== 'giant' && e.size !== 'extinction') return;
        const p = e.position;
        if (e.onWater) {
          if (e.size !== 'small') plume(p, 'steam', e.size === 'big' ? 400 : 900, e.size === 'big' ? 240 : 450, 180, 0, 'meteor');
          return;
        }
        switch (e.size) {
          case 'small':
            plume(p, 'dust', 120, 220, 150, 0, 'meteor');
            break;
          case 'big':
            plume(p, 'dust', 320, 520, 200, 0, 'meteor');
            plume(p, 'smoke', 450, 300, 420, 0.9, 'meteor');
            break;
          case 'giant':
            plume(p, 'smoke', 1100, 600, 540, 1, 'meteor');
            break;
          case 'extinction':
            plume(p, 'mushroom', 4200, 2500, 420, 1, 'meteor');
            break;
        }
      }),
      // D05: a burning area > ~0.5 ha raises a column (re-sent at 1 Hz while it burns: the merge keeps it alive)
      ev.on('wildfire.cluster', (e) => {
        if (e.cells < 20) return;
        const s = Math.sqrt(e.cells);
        const big = e.cells >= 78; // ≥ 2 ha (16 m cells)
        plume(e.position, 'smoke', Math.max(150, Math.min(1000, 110 + 30 * s)), Math.max(100, Math.min(500, 60 + 14 * s)), 300, big ? 1 : 0.6, 'wildfire');
        if (big) plume(e.position, 'fire', 0, Math.max(60, Math.min(300, 16 * s)), 60, 1, 'wildfire');
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
  }
}

registerFeature({ name: NAME, ids: ['F10'], slot: 'fx', create: (ctx) => new FarPlumesFeature(ctx) });

// ─────────────────────────────── commands ───────────────────────────────
const DOC_PLUME = 'plume <smoke|mushroom|dust|fire|steam> [here|ahead N|at <place | X Z>] [height H] [width W] [life S] — F10 a far plume (set dressing: drawn beyond 250 m, persists through reset)';
const DOC_PLUMES = 'plumes [list | clear | tint on|off] — F10 the far plumes (smoke columns on the horizon): list them, remove them all, or switch off the soot tint over the picture inside one (clean takes)';

function plumeCommand(args: string[], _raw: string, ctx: GameContext): string {
  const w = args;
  if (!ctx.fx.plume) return 'error: far plumes are not available (fx failed to start)';
  const kind = (PLUME_KINDS.includes(w[0] as PlumeKind) ? w[0] : 'smoke') as PlumeKind;
  const num = (k: string): number | undefined => {
    const i = w.indexOf(k);
    const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
    return Number.isFinite(v) ? v : undefined;
  };
  const me = playerPose(ctx);
  const o = ctx.origin.offset;
  let where: string;
  const iAt = w.indexOf('at');
  if (w.includes('here')) {
    _p.copy(me.position);
    where = 'right here';
  } else if (iAt >= 0) {
    const stop = new Set(['height', 'width', 'life']);
    const words: string[] = [];
    for (let i = iAt + 1; i < w.length && !stop.has(w[i]); i++) words.push(w[i]);
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: unknown place "${words.join(' ')}" (try: places)`;
    _p.set(t.x - o.x, 0, t.z - o.z);
    where = `at ${t.name}`;
  } else {
    const d = Math.max(0, num('ahead') ?? 600);
    _p.copy(me.position).addScaledVector(me.forward, d);
    where = `${Math.round(d)} m ahead`;
  }
  _p.y = groundAt(ctx, _p.x, _p.z);
  const id = ctx.fx.plume({ position: _p, kind, height: num('height'), width: num('width'), life: num('life'), source: 'agent' });
  if (!id) return 'error: plume refused (bad position)';
  const info = ctx.fx.plumes?.find((p) => p.id === id);
  const d = ctx.engine.camera.position.distanceTo(_p);
  return `plume ${kind} ${where} (${Math.round(_p.x + o.x)} ${Math.round(_p.z + o.z)}): ${info ? `${info.height} m tall, ${info.width} m wide, ${info.left} s left` : 'merged'} · ${Math.round(d)} m from the camera${d < 250 ? ' (too close to see: it is drawn beyond 250 m)' : ''}`;
}

function setTint(ctx: GameContext, on: boolean): void {
  const f = far(ctx);
  if (f) f.setTint(on);
  else PLUMES.soot.on = on;
}

function plumesCommand(args: string[], _raw: string, ctx: GameContext): string {
  if (args[0] === 'clear') return `🌫 ${ctx.fx.clearPlumes?.() ?? 0} far plume(s) cleared`;
  if (args[0] === 'tint') {
    const v = args[1];
    if (v === 'off' || v === 'on') setTint(ctx, v === 'on');
    else if (v !== undefined) return `error: plumes tint on|off (got "${v}")`;
    return PLUMES.soot.on
      ? `🌫 plume tint on: the picture darkens softly inside visible smoke (now ${Math.round((far(ctx)?.tintAmount ?? 0) * 100)} %)`
      : '🌫 plume tint off: the picture stays clean inside a plume (until "plumes tint on" or a page reload)';
  }
  const list = ctx.fx.plumes ?? [];
  if (!list.length) return 'no far plumes (big blasts, crashes, collapses, meteors and wildfires leave them)';
  const cam = ctx.engine.camera.position;
  const o = ctx.origin.offset;
  return `${list.length} far plume(s):\n` + list.map((p) => {
    const d = Math.round(len2(p.x - o.x - cam.x, p.z - o.z - cam.z));
    return `#${p.id} ${p.kind} at ${Math.round(p.x)} ${Math.round(p.z)} · ${p.height} m tall · age ${p.age} s · ${p.left} s left · ${d} m away · from ${p.source}`;
  }).join('\n');
}

registerAgentCommand('plume', plumeCommand, DOC_PLUME, { feature: NAME });
registerAgentCommand('plumes', plumesCommand, DOC_PLUMES, { feature: NAME });
registerAgentState(NAME, (ctx) => (ctx.fx.plumes ?? []).map((p) => ({ kind: p.kind, x: Math.round(p.x), z: Math.round(p.z), height: p.height, age: p.age })));
registerAgentState(`${NAME}.stats`, (ctx) => {
  const f = far(ctx);
  return f ? { count: f.count, inside: f.inside, tintOn: PLUMES.soot.on, tint: Math.round(f.tintAmount * 100) / 100, ...f.stats } : null;
});

registerGodItem({
  id: 'farplumes.clear', tab: 'world', section: 'World', label: 'Clear smoke plumes', icon: '🌫️', feature: NAME, kind: 'button',
  onPress: () => {
    const n = gctx?.fx.clearPlumes?.() ?? 0;
    gctx?.events.emit('toast', { text: n ? `🌫 ${n} smoke plume${n === 1 ? '' : 's'} cleared` : '🌫 no smoke plumes' });
  },
  command: 'plumes clear',
});

registerGodItem({
  id: 'farplumes.tint', tab: 'world', section: 'World', label: 'Soot tint inside smoke plumes', icon: '🎞️', feature: NAME, kind: 'toggle',
  get: () => PLUMES.soot.on,
  set: (v) => {
    if (gctx) setTint(gctx, !!v);
  },
  command: 'plumes tint off',
});

registerCodex({
  id: 'F10',
  title: 'Smoke on the horizon',
  pitch: 'Every big crash leaves a column you can see from 10 km.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Automatic: huge blasts, nukes (a mushroom for six minutes), burning crash sites, wildfires, collapses and meteors leave plumes that lean with the wind and glow at night. Fly through one for a soot-dark jolt. Tab → World → "Clear smoke plumes" removes them, "Soot tint inside smoke plumes" keeps the picture clean inside one.',
    pad: 'Automatic. GOD → World → Clear smoke plumes removes them.',
    phone: 'Automatic. ☰ GOD → World → Clear smoke plumes removes them.',
  },
  tryIt: 'sunset; weather clear; car; blast huge ahead 700; wait 1; plume smoke ahead 2500 height 900; plume dust ahead 1500; wait 3; fly airliner agl 1500',
});
