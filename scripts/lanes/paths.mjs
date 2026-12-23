// Shared paths and helpers for the 4-terminal lane system (see docs/LANES.md).
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

export const MAIN = process.env.GCA_MAIN || 'C:/Users/there/OneDrive/Desktop/crashgame';
export const ROOT = process.env.GCA_ROOT || 'C:/gca';
export const CTRL = join(ROOT, 'control');
export const LANES = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'];
export const LANE_NAMES = {
  T1: 'Performance & integration',
  T2: 'God tools, creative & camera',
  T3: 'Terra: world core & nature',
  T4: 'Wonders & disasters',
  T5: 'Roads, cities & places',
  T6: 'Destruction & ground machines',
  T7: 'Air, sea & weapons',
  T8: 'Hero, people & spectacle',
};
/** Dev-server port of each lane (5999 = the user's live preview of main, 5173 is taken). */
export const lanePort = (lane) => 6000 + Number(lane.slice(1));
export const worktree = (lane) => join(ROOT, lane);
export const queueFile = (lane) => join(CTRL, 'queues', `${lane}.md`);
export const stateFile = (lane) => join(CTRL, 'state', `${lane}.json`);
export const logDir = (lane) => join(CTRL, 'logs', lane);

const DEFAULT_CONFIG = {
  model: 'opus',
  effort: 'max',
  permissionMode: 'auto', // or 'bypassPermissions'
  smokeSlots: 1,
  pushEveryMin: 30,
  pushBranch: "part4", // GitHub branch landed work is pushed to. NOT main: Netlify deploys main (the live app)
  freezeAt: null, // ISO time: after it, no new features (P2/invent skipped), polish & fixes only
  healthEveryLands: 4,
  maxResumes: 2,
  paused: [], // lanes listed here wait (e.g. ["T3"])
  // the merge referee (scripts/lanes/referee.mjs, docs/LANES.md): checks every merge on main, reverts a breaking one
  referee: {
    on: false, // OFF until the owner wants checks again: config.json "referee": { "on": true } (live, no restart)
    revert: true, // false = only file tasks and alerts, never touch main
    revertOn: ['typecheck', 'smoke', 'mobile'], // a merge that breaks one of these is taken back; the others file a task
    maxRevertsPerDay: 3, // then only tasks and alerts: more than that means the referee itself is wrong
    fullEveryMerges: 6, // the full run (phone tour, scenarios, leak loops, hitch tour, draw audit, bundle, load, fuzz)
    fullEveryHours: 12, // … or this long after the last one, when anything was merged since
    quietHours: [1, 7], // full runs prefer these local hours; they stop waiting for them at twice the limits above
    maxCpu: 75, // browser steps wait while other programs keep the CPU busier than this (%)
    waitForFilming: true, // … and while film.mjs records from the live preview
  },
};

export function config() {
  const f = join(CTRL, 'config.json');
  try {
    const c = JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    return { ...DEFAULT_CONFIG, ...c, referee: { ...DEFAULT_CONFIG.referee, ...(c.referee ?? {}) } };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function ensureDir(d) {
  mkdirSync(d, { recursive: true });
  return d;
}

export function readJson(f, d = null) {
  try {
    return JSON.parse(readFileSync(f, 'utf8'));
  } catch {
    return d;
  }
}

export function writeJson(f, v) {
  ensureDir(dirname(f));
  writeFileSync(f, JSON.stringify(v, null, 2));
}

export function laneState(lane) {
  return readJson(stateFile(lane), { lane, status: 'idle', lands: [] });
}

export function setLaneState(lane, patch) {
  const s = { ...laneState(lane), ...patch, updated: new Date().toISOString() };
  writeJson(stateFile(lane), s);
  return s;
}

export function laneFromBranch(cwd = process.cwd()) {
  if (process.env.GCA_LANE) return process.env.GCA_LANE;
  const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' });
  const m = /^lane\/(T\d)$/.exec((r.stdout || '').trim());
  return m ? m[1] : null;
}

export function git(args, cwd, opts = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Machine-wide named lock (PID-checked, stale locks reclaimed). Returns a release function. */
export async function acquireLock(name, who, { log = console.log, pollMs = 3000 } = {}) {
  const p = join(ensureDir(join(CTRL, 'locks')), `${name}.lock`);
  let warned = false;
  for (;;) {
    try {
      const fd = openSync(p, 'wx');
      writeSync(fd, `${process.pid} ${who} ${new Date().toISOString()}`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(p);
        } catch {}
      };
    } catch {
      let holder = '';
      try {
        holder = readFileSync(p, 'utf8');
      } catch {}
      const pid = Number(holder.split(' ')[0]);
      if (!pid || !pidAlive(pid)) {
        try {
          unlinkSync(p);
        } catch {}
        continue;
      }
      if (!warned) {
        log(`[lock] waiting for "${name}" (held by ${holder})`);
        warned = true;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

export function appendLine(f, line) {
  ensureDir(dirname(f));
  appendFileSync(f, line + '\n');
}

/** Put a task line at the top of a lane's queue (its runner takes it next). */
export async function pushQueueTop(targetLane, line, who) {
  const release = await acquireLock(`queue-${targetLane}`, who, { log: () => {}, pollMs: 200 });
  try {
    const f = queueFile(targetLane);
    const q = existsSync(f) ? readFileSync(f, 'utf8') : `# ${targetLane} queue\n\n`;
    const lines = q.split('\n');
    const first = lines.findIndex((l) => /^- \[[ ~x!]\]/.test(l));
    lines.splice(first >= 0 ? first : lines.length, 0, line);
    writeFileSync(f, lines.join('\n'));
  } finally {
    release();
  }
}

/** The merge referee's heartbeat: { at, pid, doing } while its process runs, else null. */
export const refereeDir = join(CTRL, 'referee');
export function refereeAlive() {
  const a = readJson(join(refereeDir, 'alive.json'));
  return a && Date.now() - Date.parse(a.at) < 5 * 60_000 && pidAlive(a.pid) ? a : null;
}

export const exists = existsSync;
