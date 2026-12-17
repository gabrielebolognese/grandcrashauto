import type { TitleStyle } from './model';
import './storyboard.css';

/**
 * T2-N06 · Playback overlay (DOM, 0 draw calls): 2.39:1 letterbox, title cards (trailer white serif on black, neon,
 * newsreel), the 3-2-1 clapperboard, the logo sting, a beat ticker and the tap-to-stop catcher. HUD hidden through a
 * class on #ui-root while a board plays. Writes the DOM only on change.
 */
export class StoryboardTitles {
  readonly root: HTMLDivElement;
  private readonly title: HTMLDivElement;
  private readonly titleText: HTMLDivElement;
  private readonly clap: HTMLDivElement;
  private readonly clapNum: HTMLDivElement;
  private readonly clapName: HTMLDivElement;
  private readonly clapTake: HTMLDivElement;
  private readonly sting: HTMLDivElement;
  private readonly stingName: HTMLDivElement;
  private readonly ticker: HTMLDivElement;
  private readonly catcher: HTMLDivElement;
  private titleOff = -1;
  private tickerText = '';
  private playing = false;

  constructor(onTapStop: () => void) {
    const root = document.createElement('div');
    root.className = 'feat-storyboard sb-root';
    root.dataset.feature = 'storyboard';
    root.innerHTML =
      '<div class="sb-bar sb-top"></div><div class="sb-bar sb-bot"></div>' +
      '<div class="sb-catch"></div>' +
      '<div class="sb-title"><div class="sb-title-t"></div></div>' +
      '<div class="sb-clap"><div class="sb-clap-stick"></div><div class="sb-clap-body"><div class="sb-clap-name"></div><div class="sb-clap-take"></div><div class="sb-clap-num"></div></div></div>' +
      '<div class="sb-sting"><div class="sb-sting-name"></div><div class="sb-sting-logo">GRAND CRASH AUTO</div><div class="sb-sting-sub">A FILM BY YOU</div></div>' +
      '<div class="sb-ticker"></div>';
    document.body.appendChild(root);
    this.root = root;
    const q = <T extends HTMLElement>(s: string) => root.querySelector(s) as T;
    this.title = q('.sb-title');
    this.titleText = q('.sb-title-t');
    this.clap = q('.sb-clap');
    this.clapNum = q('.sb-clap-num');
    this.clapName = q('.sb-clap-name');
    this.clapTake = q('.sb-clap-take');
    this.sting = q('.sb-sting');
    this.stingName = q('.sb-sting-name');
    this.ticker = q('.sb-ticker');
    this.catcher = q('.sb-catch');
    this.catcher.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onTapStop();
    });
  }

  /** Letterbox + HUD hidden + tap catcher. */
  setPlaying(on: boolean): void {
    if (this.playing === on) return;
    this.playing = on;
    this.root.classList.toggle('sb-playing', on);
    document.getElementById('ui-root')?.classList.toggle('sb-hide-hud', on);
    if (!on) {
      this.hideTitle();
      this.clap.classList.remove('show');
      this.sting.classList.remove('show');
      this.setTicker('');
    }
  }

  clapper(name: string, take: number, n: number): void {
    this.clapName.textContent = name;
    this.clapTake.textContent = `TAKE ${take}`;
    this.clapNum.textContent = n > 0 ? String(n) : 'ACTION';
    this.clap.classList.add('show');
    this.clap.classList.toggle('snap', n <= 0);
  }

  hideClapper(): void {
    this.clap.classList.remove('show', 'snap');
  }

  /** A title card for `seconds` (real). */
  showTitle(text: string, style: TitleStyle, seconds: number, now: number): void {
    this.titleText.textContent = text;
    this.title.className = `sb-title show sb-${style}`;
    this.titleOff = now + Math.max(0.8, seconds) * 1000;
  }

  hideTitle(): void {
    this.title.classList.remove('show');
    this.titleOff = -1;
  }

  showSting(name: string): void {
    this.stingName.textContent = name;
    this.sting.classList.add('show');
  }

  setTicker(text: string): void {
    if (text === this.tickerText) return;
    this.tickerText = text;
    this.ticker.textContent = text;
    this.ticker.classList.toggle('show', !!text);
  }

  /** Per frame (cheap): title expiry. */
  update(now: number): void {
    if (this.titleOff > 0 && now >= this.titleOff) this.hideTitle();
  }

  dispose(): void {
    this.setPlaying(false);
    this.root.remove();
  }
}
