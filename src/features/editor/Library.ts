import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import { registry } from '../../game/registry';
import { codeOf, decode, decodeSync, encode, encodeSync } from './Codec';
import { ED } from './config';
import type { Editor } from './Editor';
import { cloneLayout, type Layout } from './Layout';

/** A saved layout (stored as its share code: compact, versioned, the same thing a friend would paste). */
export interface SavedLayout {
  name: string;
  code: string;
  /** Objects in it. */
  n: number;
  /** Unix seconds. */
  t: number;
  flat?: string;
}

export interface EditorSave {
  layouts: SavedLayout[];
}

/** Other features' state inside a layout (G05 crowd strokes…): save → string, load ← string (ABSOLUTE content). */
interface LayoutPart {
  key: string;
  save: (ctx: GameContext) => string;
  load: (ctx: GameContext, data: string) => void;
}

const parts = new Map<string, LayoutPart>();

/**
 * G06: join the editor's layouts. `save` returns a string ('' = nothing), `load` gets it back after the layout's world
 * is ready (flat world entered / teleported to the anchor) and its objects queued. Keep it ABSOLUTE.
 */
export function registerLayoutPart(key: string, save: (ctx: GameContext) => string, load: (ctx: GameContext, data: string) => void): void {
  if (parts.has(key)) {
    console.error(`[editor] duplicate layout part "${key}": the second one is ignored`);
    return;
  }
  parts.set(key, { key, save, load });
}

// G05's painted crowds ride along through their bookmark lines (crowd clear now; crowd stroke …), replayed as commands
registerLayoutPart(
  'crowd',
  (ctx) => {
    if (!ctx.features.crowdbrush) return '';
    const f = registry.bookmarkParts().get('crowdbrush');
    try {
      return f ? f(ctx) : '';
    } catch {
      return '';
    }
  },
  (ctx, data) => {
    if (data && ctx.commands.has('crowd')) ctx.commands.run(data);
  },
);

interface LoadJob {
  layout: Layout;
  phase: 'warp' | 'apply';
  t: number;
  started: boolean;
  label: string;
}

/**
 * G06 · Save / load / share: up to 20 layouts in the save (as codes), `layout code` (GL0 at once, the short GL1 a
 * moment later), `layout load <name | n | code>` (flat world or a teleport to the anchor first, then BUILD), the
 * `?layout=<code>` URL (once, on the first drive) and the G14 bookmark part.
 */
export class Library {
  private readonly store: FeatureSave<EditorSave>;
  private job: LoadJob | null = null;
  private codeCache: { key: string; code: string } | null = null;
  private pendingKey = '';
  private booted = false;

  constructor(private readonly ctx: GameContext, private readonly ed: Editor) {
    this.store = ctx.save.feature<EditorSave>('editor', { layouts: [] });
  }

  get layouts(): readonly SavedLayout[] {
    const l = this.store.data.layouts;
    return Array.isArray(l) ? l : [];
  }

  get busy(): boolean {
    return !!this.job;
  }

  /** The session's layout + env + other features' parts (what a code / save holds). */
  capture(): Layout | null {
    const { ctx } = this;
    const l = this.ed.layout;
    if (!l) return null;
    const out = cloneLayout(l);
    const hours = ctx.env.clockHours;
    if (typeof hours === 'number' && Number.isFinite(hours)) {
      out.env = { hours: Math.round(hours * 100) / 100, weather: String(ctx.settings.values.weather ?? 'auto'), locked: !!ctx.settings.values.timeLocked };
    }
    const ex: Record<string, string> = {};
    for (const p of parts.values()) {
      try {
        const s = p.save(ctx);
        if (s) ex[p.key] = s;
      } catch (err) {
        console.warn(`[editor] layout part ${p.key} failed to save`, err);
      }
    }
    if (Object.keys(ex).length) out.extras = ex;
    else delete out.extras;
    const flat = ctx.features.flatworld;
    if (flat?.active && flat.kind) {
      out.world.kind = 'flat';
      out.world.flat = flat.kind;
    }
    return out;
  }

  /** The share code now (GL1 when the compressed one for this exact layout is ready, else GL0 + GL1 on its way). */
  code(onReady?: (code: string) => void): string {
    const l = this.capture();
    if (!l) return 'error: no layout yet ("editor on")';
    const sync = encodeSync(l);
    // the cache key leaves the clock out (it moves every frame)
    const k = cloneLayout(l);
    delete k.env;
    const key = encodeSync(k);
    if (this.codeCache?.key === key) {
      onReady?.(this.codeCache.code);
      return this.codeCache.code;
    }
    if (this.pendingKey !== key) {
      this.pendingKey = key;
      void encode(l).then((c) => {
        this.codeCache = { key, code: c };
        if (this.pendingKey === key) this.pendingKey = '';
        onReady?.(c);
      });
    }
    return sync;
  }

  save(name?: string): string {
    const l = this.capture();
    if (!l) return 'error: no layout yet ("editor on")';
    if (!l.objects.length && !l.start) return 'error: the layout is empty: place something first';
    const nm = (name ?? '').trim().slice(0, 40) || l.name || 'layout';
    l.name = nm;
    this.ed.renameLayout(nm);
    const entry: SavedLayout = { name: nm, code: encodeSync(l), n: l.objects.length, t: Math.round(Date.now() / 1000), ...(l.world.kind === 'flat' ? { flat: l.world.flat } : {}) };
    this.store.update((d) => {
      if (!Array.isArray(d.layouts)) d.layouts = [];
      const i = d.layouts.findIndex((x) => x.name === nm);
      if (i >= 0) d.layouts.splice(i, 1);
      d.layouts.unshift(entry);
      if (d.layouts.length > ED.maxLayouts) d.layouts.length = ED.maxLayouts;
      // ≤ 1 MB in total: the oldest go first
      let total = 0;
      for (let k = 0; k < d.layouts.length; k++) {
        total += d.layouts[k].code.length;
        if (total > 1_000_000) {
          d.layouts.length = k;
          break;
        }
      }
    });
    // swap in the short code when it is ready
    void encode(l).then((c) => {
      this.store.update((d) => {
        const e = d.layouts?.find((x) => x.name === nm && x.t === entry.t);
        if (e) e.code = c;
      });
    });
    return `💾 saved "${nm}" (${entry.n} object${entry.n === 1 ? '' : 's'}, ${this.layouts.length}/${ED.maxLayouts} layouts)`;
  }

  list(): string {
    const l = this.layouts;
    if (!l.length) return 'no saved layouts yet ("layout save <name>")';
    return l.map((x, i) => `${i + 1}. ${x.name} · ${x.n} object${x.n === 1 ? '' : 's'}${x.flat ? ` · flat ${x.flat}` : ''} · ${new Date(x.t * 1000).toISOString().slice(0, 16).replace('T', ' ')}`).join('\n');
  }

  remove(ref: string): string {
    const e = this.find(ref);
    if (!e) return `error: no saved layout "${ref}"`;
    this.store.update((d) => {
      const i = d.layouts.indexOf(d.layouts.find((x) => x.name === e.name && x.t === e.t)!);
      if (i >= 0) d.layouts.splice(i, 1);
    });
    return `deleted "${e.name}"`;
  }

  private find(ref: string): SavedLayout | null {
    const l = this.layouts;
    const n = Number(ref);
    if (Number.isInteger(n) && n >= 1 && n <= l.length) return l[n - 1];
    const s = ref.trim().toLowerCase();
    return l.find((x) => x.name.toLowerCase() === s) ?? l.find((x) => x.name.toLowerCase().startsWith(s)) ?? null;
  }

  /** `layout load <name | n | code>`: returns at once, the load runs over the next frames. */
  load(ref: string): string {
    const code = codeOf(ref) ?? this.find(ref)?.code ?? null;
    if (!code) return `error: no saved layout or code "${ref}" ("layout list")`;
    const sync = decodeSync(code);
    if (sync) return this.start(sync);
    void decode(code).then(
      (l) => {
        const r = this.start(l);
        this.ctx.events.emit('toast', { text: r.replace(/^error: /, '⚠ '), ms: 2200 });
      },
      (err) => this.ctx.events.emit('toast', { text: `⚠ ${(err as Error)?.message ?? 'broken layout code'}`, ms: 2600 }),
    );
    return '📂 opening the layout…';
  }

  /** Begin loading a decoded layout: the world first (flat / teleport), then BUILD. */
  start(l: Layout): string {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') ctx.game.play();
    this.job = { layout: l, phase: 'warp', t: 0, started: false, label: l.name };
    return `📂 loading "${l.name}": ${l.objects.length} object${l.objects.length === 1 ? '' : 's'}${l.world.kind === 'flat' ? ` in the flat ${l.world.flat ?? 'studio'} world` : ''}`;
  }

  /** Per frame (real time): step a load. */
  tick(realDt: number): void {
    this.bootCheck();
    const j = this.job;
    if (!j) return;
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return;
    j.t += realDt;
    const tp = ctx.features.teleport;
    if (j.phase === 'warp') {
      if (!j.started) {
        j.started = true;
        // leave PLAY first (the old take goes away with it)
        if (this.ed.state === 'play') this.ed.build();
        const flat = ctx.features.flatworld;
        const w = j.layout.world;
        if (w.kind === 'flat') {
          if (flat && (!flat.active || flat.kind !== w.flat)) flat.enter((w.flat ?? 'studio') as Parameters<typeof flat.enter>[0]);
        } else {
          if (flat?.active) flat.leave();
          const off = ctx.origin.offset;
          const h = ctx.control.handoff();
          const dx = h.position.x + off.x - w.anchor.ax;
          const dz = h.position.z + off.z - w.anchor.az;
          if (dx * dx + dz * dz > 400 * 400 && tp) {
            // arrive 30 m back from the anchor, looking at it
            void tp.teleportTo({ ax: w.anchor.ax, az: w.anchor.az + 30, name: j.layout.name }, { exact: true, quiet: true, heading: 0 });
          }
        }
        return;
      }
      // wait for the warp (G02 / G07) and the ground, max 15 s
      const busy = !!tp?.busy;
      const hp = ctx.control.handoff().position;
      let ready = true;
      try {
        ready = ctx.terrain.isReady(hp.x, hp.z, 120);
      } catch {
        ready = true;
      }
      if ((busy || !ready) && j.t < 15) return;
      if (j.t < 0.2) return;
      j.phase = 'apply';
    }
    if (j.phase === 'apply') {
      this.job = null;
      const r = this.ed.loadLayout(j.layout);
      // env + parts after the objects are queued
      const env = j.layout.env;
      if (env) {
        try {
          ctx.env.setTime?.(env.hours);
          if (env.weather && env.weather !== 'auto') ctx.settings.set({ weather: env.weather as never });
          if (env.locked !== !!ctx.settings.values.timeLocked) ctx.settings.set({ timeLocked: env.locked });
        } catch {
          /* env */
        }
      }
      const ex = j.layout.extras;
      if (ex) {
        for (const [k, v] of Object.entries(ex)) {
          const p = parts.get(k);
          if (!p) continue;
          try {
            p.load(ctx, v);
          } catch (err) {
            console.warn(`[editor] layout part ${k} failed to load`, err);
          }
        }
      }
      ctx.events.emit('toast', { text: r.replace(/^error: /, '⚠ '), ms: 2200 });
    }
  }

  /** `?layout=<code>` / `#layout=`: once, when the game first drives. */
  private bootCheck(): void {
    if (this.booted) return;
    if (this.ctx.game.state !== 'driving') return;
    this.booted = true;
    let raw = '';
    try {
      const u = new URL(location.href);
      raw = u.searchParams.get('layout') ?? new URLSearchParams(u.hash.replace(/^#/, '')).get('layout') ?? '';
    } catch {
      raw = '';
    }
    const code = codeOf(raw);
    if (!code) return;
    const r = this.load(code);
    this.ctx.events.emit('toast', { text: r.replace(/^error: /, '⚠ '), ms: 2400 });
  }

  /** G14: a bookmarked moment reopens the layout (one line). */
  bookmarkLine(): string {
    const l = this.ed.layout;
    if (!l || (!l.objects.length && !l.start)) return '';
    const c = this.code();
    return c.startsWith('error') ? '' : `layout load ${c}`;
  }

  /** A shareable link (the current page + ?layout=). */
  link(code: string): string {
    try {
      const u = new URL(location.href);
      for (const k of ['debug', 'autostart', 'agent', 'rec', 'perf', 'perfhud', 'layout', 'bm']) u.searchParams.delete(k);
      u.hash = '';
      u.searchParams.set('layout', code);
      return u.toString();
    } catch {
      return code;
    }
  }
}
