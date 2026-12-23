import * as THREE from 'three';
import { CONFIG, type QualityLevel } from '../config';
import { gpuMemory, gpuMemoryJson, gpuMemoryReport } from '../core/gpuMemory';
import { Haptics } from '../ui/haptics';
import { restoreNow } from '../ui/contextLost';
import type { GameContext } from './contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registry } from './registry';

/**
 * Z07 · Mobile tier: commands, agent state, god item, Codex. Owner: T1.
 *   phone [json | modes]     → the effective tier: preset, phone multipliers applied, every part-4 cap, GPU memory
 *   quality [low|medium|high|auto] → switch the preset live (auto = the detected one)
 *   battery [on|off]         → Battery saver (30 fps rendering, physics 60 Hz)
 *   gpu [json|lose|restore]  → estimated GPU memory (largest textures); lose = simulate a WebGL context loss (overlay)
 *   haptics [log|test R D|blast R D] → vibration patterns: the log, the pattern a blast would give, or a fake blast
 */

/** Part-4 caps Z07 adds (logged by the tour, shown by `phone`). */
export const PART4_CAPS = ['maxActiveBodies', 'maxBodies', 'ragdolls', 'debrisChunks', 'trails', 'crowdCap', 'trafficCap', 'spawnedCap', 'farViewKm', 'impostorAtlasSize', 'shadowDistance', 'shadowMapSize', 'renderScaleMin', 'pixelRatioCap', 'postFx', 'bloom', 'antialias'] as const;

let installed = false;
const _p = new THREE.Vector3();

export function phoneJson(ctx: GameContext): Record<string, unknown> {
  const q = ctx.quality;
  const cur = q.current as unknown as Record<string, unknown>;
  const caps: Record<string, unknown> = {};
  for (const k of PART4_CAPS) caps[k] = cur[k];
  return {
    mobile: q.isMobile,
    level: q.level,
    gpu: q.gpuName,
    caps,
    batterySaver: !!ctx.settings.values.batterySaver,
    frameCapMs: +ctx.engine.minFrameMs.toFixed(1),
    renderScale: +ctx.engine.getRenderScale().toFixed(2),
    pixelRatio: +ctx.engine.stats.pixelRatio.toFixed(2),
    gpuMB: +gpuMemory.totalMB().toFixed(1),
    gpuBudgetMB: q.gpuBudgetMB,
    memoryDrops: q.memoryDrops,
    contextLost: ctx.engine.contextLost,
  };
}

function phoneText(ctx: GameContext): string {
  const j = phoneJson(ctx);
  const c = j.caps as Record<string, unknown>;
  const caps = Object.entries(c).map(([k, v]) => `${k} ${v}`).join(' · ');
  return [
    `${j.mobile ? '📱 phone tier' : '🖥 desktop tier'} · ${j.level} · ${j.gpu}`,
    caps,
    `battery saver ${j.batterySaver ? `ON (${CONFIG.quality.batterySaverFps} fps)` : 'off'} · render scale ${j.renderScale} · pixel ratio ${j.pixelRatio}`,
    `GPU memory ≈ ${j.gpuMB} MB${(j.gpuBudgetMB as number) > 0 ? ` / ${j.gpuBudgetMB} MB budget` : ''}${(j.memoryDrops as number) > 0 ? ` · memory guard step ${j.memoryDrops}` : ''}`,
  ].join('\n');
}

/** One playable per player mode (the first registered): the mobile tour becomes each to screenshot its touch layout. */
function modeList(): { mode: string; id: string; air: boolean }[] {
  const seen = new Set<string>();
  const out: { mode: string; id: string; air: boolean }[] = [];
  for (const p of registry.playables()) {
    if (seen.has(p.mode)) continue;
    seen.add(p.mode);
    out.push({ mode: p.mode, id: p.id, air: !!p.air });
  }
  return out;
}

export function installMobileCommands(ctx: GameContext): void {
  if (installed) return;
  installed = true;

  registerAgentCommand(
    'phone',
    (args) => (args[0] === 'json' ? JSON.stringify(phoneJson(ctx)) : args[0] === 'modes' ? JSON.stringify(modeList()) : phoneText(ctx)),
    'phone [json | modes] · the quality tier in use: preset, phone multipliers (people × 0.5, fragments × 0.6, far view × 0.6…), every part-4 cap (bodies, ragdolls, debris, crowds, traffic, spawned items, far view, impostor atlas, shadow distance), battery saver, GPU memory estimate',
    { aliases: ['mobile', 'tier'] },
  );

  registerAgentCommand(
    'quality',
    (args) => {
      const w = args[0] ?? '';
      if (!w) return phoneText(ctx);
      // Z10: quality auto on | off = the governor (Settings → Graphics → Auto quality); quality governor [json] = its state
      if (w === 'auto' && (args[1] === 'on' || args[1] === 'off')) {
        ctx.settings.set({ autoQuality: args[1] === 'on' });
        return `auto quality ${args[1]}${args[1] === 'on' ? ' (live play may trim far crowds, view and effects under load; recordings are always full quality)' : ' (presets only)'}`;
      }
      if (w === 'governor' || w === 'gov') {
        const j = ctx.quality.governor.json(!!ctx.settings.values.autoQuality);
        if (args[1] === 'json') return JSON.stringify(j);
        const c = Object.entries(j.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} −${n}`).join(' · ') || 'nothing lowered';
        const log = j.log.slice(0, 6).map((e) => `  ${e.t.toFixed(1)} s ${e.dir} ${e.knob} → ${e.step} (${e.bound}, ${e.why})`);
        return [`auto quality ${j.enabled ? 'on' : 'off'}${ctx.quality.recording ? ' (paused: recording mode)' : ''} · render scale ${ctx.engine.getRenderScale().toFixed(2)} · step ${j.step} · ${j.bound}-bound${j.spectacle ? ' · spectacle (effects protected)' : ''} · ${c} · ${j.transitions} transitions`, ...log].join('\n');
      }
      if (w === 'auto') {
        ctx.settings.applyPreset(ctx.save.data.detectedQuality ?? ctx.quality.level, false);
        return `quality auto → ${ctx.quality.level}`;
      }
      if (w !== 'low' && w !== 'medium' && w !== 'high') return 'error: quality low | medium | high | auto';
      ctx.settings.applyPreset(w as QualityLevel, true);
      return `quality ${ctx.quality.level}${ctx.quality.isMobile ? ' (phone tier)' : ''}`;
    },
    'quality [low | medium | high | auto] · switch the graphics preset live (same as Settings → Graphics; phones apply the phone multipliers on top). Film on desktop medium or high. quality auto on | off = the auto quality governor (trims far crowds, view, effects under load; never while filming) · quality governor [json] = its step, bound and log',
  );

  registerAgentCommand(
    'battery',
    (args) => {
      const w = args[0] ?? '';
      const on = w === 'on' ? true : w === 'off' ? false : w === '' ? !ctx.settings.values.batterySaver : null;
      if (on === null) return 'error: battery [on | off]';
      ctx.settings.set({ batterySaver: on });
      return on ? `🔋 battery saver ON: ${CONFIG.quality.batterySaverFps} fps rendering, physics still 60 Hz` : '🔋 battery saver off';
    },
    'battery [on | off] · Battery saver: renders at most 30 frames per second (half the GPU work, cooler phone), physics keeps its 60 Hz step. No argument = toggle',
    { aliases: ['batterysaver'] },
  );

  registerAgentCommand(
    'gpu',
    (args) => {
      const w = args[0] ?? '';
      if (w === 'json') return JSON.stringify(gpuMemoryJson());
      if (w === 'lose') {
        const ext = ctx.engine.renderer.getContext().getExtension('WEBGL_lose_context');
        if (!ext) return 'error: WEBGL_lose_context unavailable';
        ext.loseContext();
        return '⚡ WebGL context lost (simulated): "Tap to restore" saves a bookmark and reloads';
      }
      if (w === 'restore') {
        if (!ctx.engine.contextLost) return 'error: the context is not lost';
        restoreNow(ctx);
        return 'restoring…';
      }
      return gpuMemoryReport();
    },
    'gpu [json | lose | restore] · estimated GPU memory (textures, buffers, render targets, canvas; phones budget 350 MB) + the largest textures. lose = simulate a WebGL context loss (the "Tap to restore" overlay), restore = the tap (bookmark + reload)',
  );

  registerAgentCommand(
    'haptics',
    (args) => {
      const ui = ctx.ui as unknown as { haptics?: Haptics };
      const w = args[0] ?? 'log';
      if (w === 'test' || w === 'blast') {
        const r = Number(args[1] ?? 6);
        const d = Number(args[2] ?? 20);
        if (!(r > 0) || !(d >= 0)) return 'error: haptics test <radius m> <distance m>';
        const pat = Haptics.patternFor(r, d);
        if (w === 'blast' && ui.haptics) {
          // a pretend blast d m in front of the camera (nothing explodes): the real pipeline, delay included
          const cam = ctx.engine.camera;
          cam.getWorldDirection(_p).multiplyScalar(d).add(cam.position);
          ui.haptics.blast(_p, r);
        }
        const delay = Math.min(CONFIG.quality.haptics.maxDelayS, d / CONFIG.quality.haptics.speedOfSound);
        return `r ${r} m at ${d} m → ${pat ? `[${pat.join(', ')}] after ${delay.toFixed(2)} s` : 'nothing (too far to feel)'}${ctx.settings.values.vibration ? '' : ' · Vibration is off in Settings'}`;
      }
      const log = ui.haptics?.log ?? [];
      if (!log.length) return 'no haptic patterns yet (blow something up; Android only, Settings → Controls → Vibration)';
      return log.map((e) => `${e.fired ? '📳' : '·'} r ${e.r} m · d ${e.d} m · +${e.delayS} s · [${e.pattern.join(', ')}]`).join('\n');
    },
    'haptics [log | test R D | blast R D] · phone vibration of blasts: log = the last patterns (📳 fired, · skipped by the 250 ms gap), test = the pattern a blast of radius R m at D m gives, blast = feel one (no explosion). Android only (iOS has no vibration API)',
    { aliases: ['haptic'] },
  );

  registerAgentState('phone', () => ({
    mobile: ctx.quality.isMobile,
    level: ctx.quality.level,
    battery: !!ctx.settings.values.batterySaver,
    gpuMB: Math.round(gpuMemory.totalMB()),
    drops: ctx.quality.memoryDrops,
  }));

  registerGodItem({
    id: 'core.batterySaver', tab: 'world', section: 'Performance', label: `Battery saver (${CONFIG.quality.batterySaverFps} fps)`, icon: '🔋', feature: 'core', kind: 'toggle',
    get: () => !!ctx.settings.values.batterySaver,
    set: (v) => ctx.settings.set({ batterySaver: !!v }),
    command: 'battery on',
  });

  registerCodex({
    id: 'core.phone', title: 'Play on your phone', category: 'Basics', feature: 'core',
    pitch: 'Full god mode in your pocket: big buttons, haptic blasts, battery saver. Phones get their own tier (fewer people and fragments, nearer far view) so the city keeps 30 fps; every blast buzzes by its size and arrives with its shock front.',
    controls: {
      pc: 'nothing new: Settings → Graphics → Quality; `phone` shows the tier in use',
      pad: 'nothing new',
      phone: '☰ top-left = god menu, FIRE bottom-right, hold 💥 to reset · Settings → Graphics → Battery saver (30 fps) · Settings → Controls → Vibration',
    },
    tryIt: 'become hero; teleport downtown',
  });
}
