import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { BalloonHitKind, Fiesta, Fiestas, FiestaSoundHook } from './balloons/Fiesta';
import type { AirShows, Team } from './airshow/Team';
import { SCFG } from './config';

/**
 * Y14-b · SKY SHOW SOUND (T7, a thin synth on the game's AudioContext until F11 owns these; `TODO(F11)`).
 *  - Burner roar: ONE held voice (pink noise → roar band + low body) whose level is the sum of every lit burner
 *    weighted by distance, panned to where the loudest ones are; a sharp rise (the night glow's pulse: every burner at
 *    once) adds a "fwump" ignition transient. Read straight from the balloons each frame (no events).
 *  - Ignitions (Fiestas.sound.ignite): a deep whoomph + crackle, heard d / 343 s late.
 *  - balloonHit: pierce = ripping nylon (zipper-modulated hiss + a flap), ingest = rip + a choked engine cough.
 *  - Jet passes: per team, the member closest to its closest approach (< 0.9 s, < passNear m) = one FORMATION roar
 *    (louder with every member within 140 m of it), turbine whine / prop buzz falling through the pass, jet crackle.
 *  - Crowds (C04 beds through events): airshowCue → `crowds2.cheer` at the crowd line (a manoeuvre = a swell, the heart
 *    threaded / finale / join = a roar), breakaway = `npcStartled` screams; a fiesta wave lifting off = a cheer on the
 *    field; a balloon set alight near the field = gasps / screams.
 */
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();
const _right = new THREE.Vector3();
const _cp = new THREE.Vector3();

export class ShowSound implements FiestaSoundHook {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private brown: AudioBuffer | null = null;
  // burner bed
  private bedG: GainNode | null = null;
  private bedPan: StereoPannerNode | null = null;
  private bedBp: BiquadFilterNode | null = null;
  private bedSrc: AudioBufferSourceNode | null = null;
  private bedT = 0;
  private bedW = 0;
  private fwumpT = 0;
  private voices = 0;
  /** Per team id: real-clock time until its next pass roar. */
  private passCool = new Map<number, number>();
  private now = 0;
  /** Counters (agent state). */
  readonly stats = { burnerPeak: 0, whoomps: 0, rips: 0, passes: 0, cheers: 0, screams: 0 };

  constructor(private ctx: GameContext, private fiestas: Fiestas, private shows: AirShows) {}

  // ───────────────────────────── plumbing ─────────────────────────────
  /** The game's AudioContext once unlocked (shared), at the sfx volume. */
  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.disposeNodes();
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 2);
      // pink-ish (burners, fabric) and brown (rumble) noise loops
      this.noise = a.createBuffer(1, len, a.sampleRate);
      this.brown = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0), e = this.brown.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0, last = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + w * 0.029591;
        b1 = 0.985 * b1 + w * 0.032534;
        b2 = 0.95 * b2 + w * 0.048056;
        d[i] = (b0 + b1 + b2 + w * 0.05) * 2.2;
        last = (last + 0.04 * w) / 1.04;
        e[i] = last * 3.4;
      }
      this.voices = 0;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    this.out!.gain.value = lvl * 0.9;
    return lvl > 0.001;
  }

  private pan(x: number, z: number): number {
    const cam = this.ctx.engine.camera;
    _right.set(1, 0, 0).applyQuaternion(cam.quaternion);
    _r.set(x - cam.position.x, 0, z - cam.position.z);
    const l = _r.length();
    return l > 1 ? THREE.MathUtils.clamp(_r.dot(_right) / l, -1, 1) * 0.85 : 0;
  }

  /** Release a one-shot's nodes when its source ends. */
  private done(src: AudioScheduledSourceNode, nodes: AudioNode[]): void {
    this.voices++;
    src.onended = () => {
      this.voices = Math.max(0, this.voices - 1);
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {
          /* gone */
        }
      }
    };
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(realDt: number): void {
    this.now += realDt;
    const ctx = this.ctx;
    const running = ctx.game.state === 'driving' || ctx.game.state === 'menu' || ctx.game.state === 'title';
    this.bedT -= realDt;
    this.fwumpT -= realDt;
    if (this.bedT > 0) return;
    this.bedT = 0.05;
    if (!running || (!this.fiestas.list.length && !this.shows.teams.length)) {
      this.setBed(0, 0);
      return;
    }
    if (!this.ready()) return;
    this.burners();
    this.passes();
  }

  /** Sum the lit burners near the camera → the bed level + pan; a sharp rise = a fwump. */
  private burners(): void {
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = cam.x + off.x, cy = cam.y, cz = cam.z + off.z;
    let W = 0, px = 0, pz = 0;
    for (const f of this.fiestas.list) {
      if (cx < f.minX - 2500 || cx > f.maxX + 2500 || cz < f.minZ - 2500 || cz > f.maxZ + 2500) continue;
      for (const b of f.balloons) {
        if (b.burner < 0.03) continue;
        const dx = b.ax - cx, dy = b.ay + 4 * b.scale - cy, dz = b.az - cz;
        const d2 = dx * dx + dy * dy + dz * dz;
        const w = (b.burner * Math.min(3, b.scale)) / (1 + d2 / 1600);
        W += w;
        px += dx * w;
        pz += dz * w;
      }
    }
    const k = Math.min(1.2, Math.sqrt(W) * 0.75);
    const pan = W > 1e-4 ? this.pan(cam.x + px / W, cam.z + pz / W) : 0;
    if (k > this.stats.burnerPeak) this.stats.burnerPeak = Math.round(k * 100) / 100;
    // a sharp rise: every burner of the glow field lighting together, or the nearest one firing up
    if (k > this.bedW * 1.5 + 0.08 && this.fwumpT <= 0) {
      this.fwumpT = 0.3;
      this.fwump(Math.min(1, k), pan);
    }
    this.bedW = k;
    this.setBed(k, pan);
  }

  private setBed(k: number, pan: number): void {
    const a = this.ac;
    if (!a || !this.out) return;
    if (!this.bedG) {
      if (k < 0.01) return;
      // build once: pink noise → body lowpass + roar band, a slow flutter on the band
      const src = a.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const lp = a.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 900;
      const bp = a.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 480;
      bp.Q.value = 0.8;
      const g = a.createGain();
      g.gain.value = 0;
      const pn = a.createStereoPanner();
      src.connect(lp);
      lp.connect(g);
      src.connect(bp);
      bp.connect(g);
      g.connect(pn);
      pn.connect(this.out);
      src.start();
      this.bedSrc = src;
      this.bedG = g;
      this.bedPan = pn;
      this.bedBp = bp;
    }
    const t = a.currentTime;
    this.bedG.gain.setTargetAtTime(k * 0.42, t, 0.06);
    this.bedPan!.pan.setTargetAtTime(pan, t, 0.1);
    // the flame "breathes": the roar band wanders
    this.bedBp!.frequency.setTargetAtTime(420 + 160 * Math.random() + 120 * k, t, 0.08);
  }

  /** The burner valve opening: a short low thump + hiss. */
  private fwump(k: number, pan: number): void {
    if (this.voices > 10) return;
    const a = this.ac!;
    const t0 = a.currentTime;
    const src = a.createBufferSource();
    src.buffer = this.brown;
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t0);
    lp.frequency.exponentialRampToValueAtTime(160, t0 + 0.35);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.5 * k + 0.05, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.45);
    const pn = a.createStereoPanner();
    pn.pan.value = pan;
    src.connect(lp);
    lp.connect(g);
    g.connect(pn);
    pn.connect(this.out!);
    src.start(t0, Math.random() * 1.2);
    src.stop(t0 + 0.5);
    this.done(src, [src, lp, g, pn]);
  }

  // ───────────────────────────── fiesta hooks ─────────────────────────────
  /** Fiestas.sound: an envelope caught fire at ABSOLUTE (ax, ay, az). */
  ignite(ax: number, ay: number, az: number, scale: number): void {
    const off = this.ctx.origin.offset;
    const lx = ax - off.x, lz = az - off.z;
    const cam = this.ctx.engine.camera.position;
    const d = Math.sqrt((lx - cam.x) ** 2 + (ay - cam.y) ** 2 + (lz - cam.z) ** 2);
    this.screamNear(lx, ay, lz, 50);
    if (d > 3000 || this.voices > 12 || !this.ready()) return;
    this.stats.whoomps++;
    const a = this.ac!;
    const t0 = a.currentTime + d / 343;
    const vol = Math.min(1, (0.25 + 0.2 * Math.min(3, scale)) / (1 + d / 180));
    const pan = this.pan(lx, lz);
    // the whoomph: brown noise, a lowpass opening then closing
    const src = a.createBufferSource();
    src.buffer = this.brown;
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 1.2;
    lp.frequency.setValueAtTime(90, t0);
    lp.frequency.exponentialRampToValueAtTime(1100 / (1 + d / 900), t0 + 0.25);
    lp.frequency.exponentialRampToValueAtTime(180, t0 + 1.6);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.12);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 2.2);
    // crackle: high noise with a fast random-ish tremolo (a square LFO)
    const cr = a.createBufferSource();
    cr.buffer = this.noise;
    const hp = a.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2400;
    const cg = a.createGain();
    cg.gain.setValueAtTime(0.0001, t0);
    cg.gain.exponentialRampToValueAtTime(vol * 0.35 / (1 + d / 400), t0 + 0.2);
    cg.gain.exponentialRampToValueAtTime(0.0001, t0 + 2.6);
    const lfo = a.createOscillator();
    lfo.type = 'square';
    lfo.frequency.value = 13 + Math.random() * 9;
    const lg = a.createGain();
    lg.gain.value = 0.5;
    const tg = a.createGain();
    tg.gain.value = 0.5;
    lfo.connect(lg);
    lg.connect(tg.gain);
    const pn = a.createStereoPanner();
    pn.pan.value = pan;
    src.connect(lp);
    lp.connect(g);
    g.connect(pn);
    cr.connect(hp);
    hp.connect(cg);
    cg.connect(tg);
    tg.connect(pn);
    pn.connect(this.out!);
    src.start(t0, Math.random() * 1.2);
    src.stop(t0 + 2.3);
    cr.start(t0, Math.random() * 1.2);
    cr.stop(t0 + 2.7);
    lfo.start(t0);
    lfo.stop(t0 + 2.7);
    this.done(cr, [src, lp, g, cr, hp, cg, lfo, lg, tg, pn]);
  }

  /** Fiestas.sound: a wave lifted off: the field cheers (people on the launch field). */
  wave(f: Fiesta, wave: number): void {
    const off = this.ctx.origin.offset;
    _v.set(f.cx - off.x, f.gy + 2, f.cz - off.z);
    const cam = this.ctx.engine.camera.position;
    if (cam.distanceTo(_v) > 2500) return;
    this.stats.cheers++;
    this.ctx.events.emit('crowds2.cheer', { position: _v, count: wave === 0 ? 160 : 90, seconds: wave === 0 ? 5 : 3 });
  }

  /** balloonHit (LOCAL position). */
  onBalloonHit(p: THREE.Vector3, kind: BalloonHitKind): void {
    if (kind === 'fire') return; // ignite() makes the whoomph
    if (this.voices > 12 || !this.ready()) return;
    const cam = this.ctx.engine.camera.position;
    const d = cam.distanceTo(p);
    if (d > 1500) return;
    this.stats.rips++;
    const a = this.ac!;
    const t0 = a.currentTime + d / 343;
    const vol = Math.min(0.9, 0.7 / (1 + d / 90));
    const pan = this.pan(p.x, p.z);
    // ripping nylon: band-passed noise chopped by a fast square (the zipper), sliding down
    const src = a.createBufferSource();
    src.buffer = this.noise;
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(2600, t0);
    bp.frequency.exponentialRampToValueAtTime(900, t0 + 0.55);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(vol * 0.5, t0 + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.7);
    const lfo = a.createOscillator();
    lfo.type = 'square';
    lfo.frequency.setValueAtTime(95, t0);
    lfo.frequency.exponentialRampToValueAtTime(38, t0 + 0.6);
    const lg = a.createGain();
    lg.gain.value = 0.45;
    const tg = a.createGain();
    tg.gain.value = 0.55;
    lfo.connect(lg);
    lg.connect(tg.gain);
    // the envelope flapping as the air goes out of it: a low wobbling thump
    const fl = a.createOscillator();
    fl.type = 'sine';
    fl.frequency.setValueAtTime(kind === 'ingest' ? 70 : 52, t0);
    fl.frequency.exponentialRampToValueAtTime(30, t0 + 1.2);
    const fg = a.createGain();
    fg.gain.setValueAtTime(0.0001, t0);
    fg.gain.exponentialRampToValueAtTime(vol * (kind === 'ingest' ? 0.9 : 0.5), t0 + 0.06);
    fg.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.3);
    const pn = a.createStereoPanner();
    pn.pan.value = pan;
    src.connect(bp);
    bp.connect(g);
    g.connect(tg);
    tg.connect(pn);
    fl.connect(fg);
    fg.connect(pn);
    pn.connect(this.out!);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + 0.75);
    lfo.start(t0);
    lfo.stop(t0 + 0.75);
    fl.start(t0);
    fl.stop(t0 + 1.35);
    this.done(fl, [src, bp, g, lfo, lg, tg, fl, fg, pn]);
    this.screamNear(p.x, p.y, p.z, 24);
  }

  /** People on a fiesta field near this LOCAL point gasp / scream (C04 panic bed, > 6 people = audible). */
  private screamNear(x: number, y: number, z: number, n: number): void {
    const off = this.ctx.origin.offset;
    for (const f of this.fiestas.list) {
      const lx = f.cx - off.x, lz = f.cz - off.z;
      if ((x - lx) ** 2 + (z - lz) ** 2 > 1200 * 1200 || y - f.gy > 900) continue;
      this.stats.screams++;
      _cp.set(lx, f.gy + 2, lz);
      this.ctx.events.emit('npcStartled', { position: _cp, count: n, scream: true, level: 0.8 });
      return;
    }
  }

  // ───────────────────────────── air shows ─────────────────────────────
  /** The crowd line of a team (LOCAL). */
  private crowdAt(t: Team, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const W = SCFG.airshow.crowdW * (t.v / 140) + 30;
    return out.set(t.cx + t.sx * W - off.x, t.gy + 3, t.cz + t.sz * W - off.z);
  }

  /** airshowCue → the crowd. */
  onCue(name: string, team: string): void {
    const t = this.shows.teams.find((q) => q.name === team) ?? this.shows.nearest();
    if (!t) return;
    this.crowdAt(t, _cp);
    if (this.ctx.engine.camera.position.distanceTo(_cp) > 4000) return;
    if (name === 'breakaway') {
      this.stats.screams++;
      this.ctx.events.emit('npcStartled', { position: _cp, count: 220, scream: true });
      return;
    }
    if (name === 'leave') return;
    const big = name === 'threaded' || name === 'pyro' || name === 'finale' || name === 'join' || name === 'start' || name === 'reformed' || name === 'bombburst';
    this.stats.cheers++;
    this.ctx.events.emit('crowds2.cheer', { position: _cp, count: big ? 260 : 140, seconds: big ? 6 : 2.5 });
  }

  /** Per team: the member nearest its closest approach to the camera → one formation roar. */
  private passes(): void {
    const sky = this.ctx.skyTraffic;
    if (!sky || !this.shows.teams.length) return;
    const N = SCFG.sound;
    const cam = this.ctx.engine.camera.position;
    for (const t of this.shows.teams) {
      const cool = this.passCool.get(t.id) ?? 0;
      if (this.now < cool) continue;
      let best = -1, bestT = 0, bestMiss = Infinity, bestV = 0, n = 0;
      for (let i = 0; i < t.members.length; i++) {
        const m = t.members[i];
        if (m.lost || m.id < 0) continue;
        const p = sky.byId(m.id);
        if (!p || p.hit) continue;
        const v = p.vel;
        const v2 = v.x * v.x + v.y * v.y + v.z * v.z;
        if (v2 < 400) continue;
        const rx = p.pos.x - cam.x, ry = p.pos.y - cam.y, rz = p.pos.z - cam.z;
        // relative to the listener (joined = flying with them: no pass)
        const tStar = -(rx * v.x + ry * v.y + rz * v.z) / v2;
        if (tStar < 0 || tStar > 0.9) continue;
        const mx = rx + v.x * tStar, my = ry + v.y * tStar, mz = rz + v.z * tStar;
        const miss = Math.sqrt(mx * mx + my * my + mz * mz);
        if (miss < bestMiss) {
          bestMiss = miss;
          best = i;
          bestT = tStar;
          bestV = Math.sqrt(v2);
        }
      }
      const near = t.kind === 'daisy' ? N.passNearProp : N.passNear;
      if (best < 0 || bestMiss > near || this.shows.joined === t) continue;
      // the formation around it: every member within 140 m
      const lead = sky.byId(t.members[best].id)!;
      for (const m of t.members) {
        if (m.lost || m.id < 0) continue;
        const p = sky.byId(m.id);
        if (p && !p.hit && p.pos.distanceTo(lead.pos) < 140) n++;
      }
      this.passCool.set(t.id, this.now + bestT + N.passGap);
      this.roar(lead.pos, bestT, 1 - bestMiss / near, Math.max(1, n), bestV, t.kind === 'daisy');
      // over the crowd: they cheer the pass
      this.crowdAt(t, _cp);
      if (lead.pos.distanceTo(_cp) < 600) {
        this.stats.cheers++;
        this.ctx.events.emit('crowds2.cheer', { position: _cp, count: 120 + 20 * n, seconds: 2 + bestT });
      }
    }
  }

  /** A formation pass: brown-noise roar peaking in tca s, whine / buzz falling through the pass, jets crackle. */
  private roar(pos: THREE.Vector3, tca: number, near: number, n: number, speed: number, prop: boolean): void {
    if (this.voices > 12) return;
    this.stats.passes++;
    const a = this.ac!;
    const t0 = a.currentTime;
    const peak = t0 + Math.max(0.12, tca);
    const end = peak + 2.6 + n * 0.15;
    const pan0 = this.pan(pos.x, pos.z);
    const k = Math.min(1.6, 0.6 + 0.12 * n);
    const vol = Math.min(1, (0.18 + 0.7 * near * near) * k);
    const dop = Math.min(0.25, speed / 900);
    const src = a.createBufferSource();
    src.buffer = this.brown;
    src.loop = true;
    src.playbackRate.setValueAtTime(1 + dop, t0);
    src.playbackRate.setValueAtTime(1 + dop, peak);
    src.playbackRate.linearRampToValueAtTime(1 - dop, peak + 0.5);
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.9;
    lp.frequency.setValueAtTime(260, t0);
    lp.frequency.exponentialRampToValueAtTime(prop ? 900 + 900 * near : 1400 + 2600 * near, peak);
    lp.frequency.exponentialRampToValueAtTime(240, end);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, peak);
    g.gain.exponentialRampToValueAtTime(vol * 0.3, peak + 1.1);
    g.gain.exponentialRampToValueAtTime(0.0001, end);
    const pn = a.createStereoPanner();
    pn.pan.setValueAtTime(pan0, t0);
    pn.pan.setValueAtTime(pan0, peak - 0.1);
    pn.pan.linearRampToValueAtTime(-pan0 * 0.8, peak + 0.6);
    src.connect(lp);
    lp.connect(g);
    g.connect(pn);
    // turbine whine (jets: several detuned = a formation) / prop buzz, dropping a tone through the pass
    const osc = a.createOscillator();
    osc.type = prop ? 'square' : 'sawtooth';
    const f0 = prop ? 104 : 1750;
    osc.frequency.setValueAtTime(f0 * (1 + dop), t0);
    osc.frequency.setValueAtTime(f0 * (1 + dop), peak - 0.05);
    osc.frequency.exponentialRampToValueAtTime(f0 * (1 - dop), peak + 0.45);
    osc.detune.value = n > 1 ? 18 : 0;
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = prop ? 2 : 6;
    bp.frequency.value = f0;
    const og = a.createGain();
    const ov = vol * (prop ? 0.12 : 0.06);
    og.gain.setValueAtTime(0.0001, t0);
    og.gain.exponentialRampToValueAtTime(ov, peak);
    og.gain.exponentialRampToValueAtTime(0.0001, peak + 1.8);
    osc.connect(bp);
    bp.connect(og);
    og.connect(pn);
    pn.connect(this.out!);
    const nodes: AudioNode[] = [src, lp, g, pn, osc, bp, og];
    // jet crackle after the pass (the exhaust tearing the air): chopped high noise
    if (!prop) {
      const cr = a.createBufferSource();
      cr.buffer = this.noise;
      cr.loop = true;
      const hp = a.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 1800;
      const cg = a.createGain();
      cg.gain.setValueAtTime(0.0001, t0);
      cg.gain.setValueAtTime(0.0001, peak);
      cg.gain.exponentialRampToValueAtTime(vol * 0.3, peak + 0.15);
      cg.gain.exponentialRampToValueAtTime(0.0001, peak + 1.6);
      const lfo = a.createOscillator();
      lfo.type = 'square';
      lfo.frequency.value = 27;
      const lg = a.createGain();
      lg.gain.value = 0.5;
      const tg = a.createGain();
      tg.gain.value = 0.5;
      lfo.connect(lg);
      lg.connect(tg.gain);
      cr.connect(hp);
      hp.connect(cg);
      cg.connect(tg);
      tg.connect(pn);
      cr.start(t0, Math.random());
      cr.stop(peak + 1.7);
      lfo.start(t0);
      lfo.stop(peak + 1.7);
      nodes.push(cr, hp, cg, lfo, lg, tg);
    }
    src.start(t0, Math.random() * 1.5);
    src.stop(end + 0.05);
    osc.start(t0);
    osc.stop(peak + 1.9);
    this.done(src, nodes);
  }

  // ───────────────────────────── teardown ─────────────────────────────
  private disposeNodes(): void {
    try {
      this.bedSrc?.stop();
    } catch {
      /* stopped */
    }
    for (const n of [this.bedSrc, this.bedG, this.bedPan, this.bedBp, this.out]) {
      try {
        n?.disconnect();
      } catch {
        /* closed */
      }
    }
    this.bedSrc = null;
    this.bedG = null;
    this.bedPan = null;
    this.bedBp = null;
    this.out = null;
  }

  dispose(): void {
    this.disposeNodes();
    this.ac = null;
    this.passCool.clear();
  }
}
