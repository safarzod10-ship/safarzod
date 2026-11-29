/**
 * The frame of the game UI: treasury strip on top, navigation at the bottom,
 * one bottom sheet at a time, a mode bar for placing / expanding, toasts.
 */
import { RESOURCES, type Res } from '../../game/config.ts';
import { btn, h, num, perHour } from '../dom.ts';
import { NAV_SVG, RES_SVG, UI_SVG } from '../icons.ts';
import { haptic, setBack } from '../tg.ts';

export type Tab = 'map' | 'build' | 'market' | 'city' | 'profile' | 'land';

export interface Screen {
  title: string;
  sub?: string;
  mount(body: HTMLElement): void;
  /** Live refresh (store changed or a second passed). */
  update?(): void;
  dispose?(): void;
}

export interface TopValues {
  name: string;
  th: number;
  res: Record<Res, number>;
  perHour: Partial<Record<Res, number>>;
  crystals: number;
  pop: number;
  housing: number;
  happiness: number;
  /** storage per resource */
  cap: Record<Res, number>;
}

/** A round button of the action bar shown under a selected building (as in Clash of Clans). */
export interface ActButton {
  icon: string;
  label: string;
  /** a cost line or other small html under the label */
  sub?: string;
  kind?: 'info' | 'up' | 'gem' | 'cut' | 'move';
  disabled?: boolean;
  /** data-act attribute (the tutorial points at it) */
  act?: string;
  onClick: () => void;
}

interface Gauge {
  el: HTMLButtonElement;
  v: HTMLElement;
  fill: HTMLElement;
}

export class Shell {
  readonly root: HTMLElement;
  private readonly navBtns = new Map<Tab, HTMLButtonElement>();
  private readonly sheetEl: HTMLElement;
  private readonly sheetTitle: HTMLElement;
  private readonly sheetSub: HTMLElement;
  private readonly sheetBody: HTMLElement;
  private screen: Screen | null = null;
  private readonly modeEl: HTMLElement;
  readonly modeTitle: HTMLElement;
  readonly modeMsg: HTMLElement;
  readonly modeTools: HTMLElement;
  private modeClose: (() => void) | null = null;
  private readonly toastEl: HTMLElement;
  private toastTimer = 0;
  readonly side: HTMLElement;
  readonly guide: HTMLElement;
  readonly plotLabel: HTMLElement;
  /** floating layer for things pinned to map positions (confirm buttons, price tags) */
  readonly pins: HTMLElement;
  private readonly badge: { th: HTMLElement; name: HTMLElement; pop: HTMLElement; mood: HTMLElement };
  private readonly gauges = new Map<Res, Gauge>();
  private readonly crystals: HTMLElement;
  private readonly buildersEl: HTMLElement;
  private readonly actEl: HTMLElement;
  private readonly actTitle: HTMLElement;
  private readonly actSub: HTMLElement;
  private readonly actRow: HTMLElement;
  onBuilders: (() => void) | null = null;
  onTab: ((t: Tab) => void) | null = null;
  onTreasury: (() => void) | null = null;
  onProfile: (() => void) | null = null;
  tab: Tab = 'map';

  constructor(parent: HTMLElement) {
    this.root = h('div', 't-app no-city', parent);
    this.pins = h('div', 't-pins', this.root);
    this.plotLabel = h('div', 't-plotlabel', this.root);

    // top left: the village badge (town hall level, name, people)
    const top = h('div', 't-hud', this.root);
    const badge = btn(null, 't-badge', '', () => this.onTab?.('city'));
    const shield = h('span', 't-shield', badge);
    const thNum = h('b', '', shield);
    const info = h('span', 't-badge__info', badge);
    const name = h('b', '', info);
    const line = h('span', 't-badge__line', info);
    line.innerHTML = RES_SVG.pop;
    const pop = h('span', '', line);
    const mood = h('span', 't-mood', line);
    this.badge = { th: thNum, name, pop, mood };
    // builders at work, as in Clash of Clans: "1/2"
    const left = h('div', 't-hud__left', top);
    left.appendChild(badge);
    const bld = btn(left, 't-builders', `${UI_SVG.hammer}`, () => this.onBuilders?.());
    h('small', '', bld, 'Строители');
    this.buildersEl = h('b', '', bld);

    // top right: resources with their storage gauges, crystals under them
    const res = h('div', 't-res', top);
    for (const r of RESOURCES) {
      const el = btn(res, `t-gauge is-${r}`, '', () => this.onTreasury?.());
      const ic = h('span', 't-gauge__ic', el);
      ic.innerHTML = RES_SVG[r];
      const v = h('b', '', el);
      const bar = h('span', 't-gauge__bar', el);
      const fill = h('i', '', bar);
      this.gauges.set(r, { el, v, fill });
    }
    const cry = btn(res, 't-gauge is-crystals', '', () => this.onProfile?.());
    h('span', 't-gauge__ic', cry).innerHTML = RES_SVG.crystals;
    this.crystals = h('b', '', cry);
    h('span', 't-gauge__plus', cry).innerHTML = UI_SVG.plus;

    this.guide = h('div', 't-guide', this.root);
    this.guide.hidden = true;

    this.side = h('div', 't-side', this.root);

    // sheet
    this.sheetEl = h('section', 't-sheet', this.root);
    const head = h('div', 't-sheet__head', this.sheetEl);
    const titles = h('div', '', head);
    titles.style.flex = '1';
    this.sheetTitle = h('h2', 't-sheet__title', titles);
    this.sheetSub = h('p', 't-sheet__sub', titles);
    btn(head, 't-x', UI_SVG.close, () => this.closeSheet());
    this.sheetBody = h('div', 't-sheet__body', this.sheetEl);

    // the action bar of a selected building or tree
    this.actEl = h('div', 't-act', this.root);
    const at = h('div', 't-act__head', this.actEl);
    this.actTitle = h('b', '', at);
    this.actSub = h('small', '', at);
    this.actRow = h('div', 't-act__row', this.actEl);

    // mode bar
    this.modeEl = h('div', 't-mode', this.root);
    const mt = h('div', 't-mode__top', this.modeEl);
    this.modeTitle = h('b', '', mt);
    this.modeTitle.style.flex = '1';
    btn(mt, 't-x', UI_SVG.close, () => this.modeClose?.());
    this.modeMsg = h('div', 't-mode__msg', this.modeEl);
    this.modeTools = h('div', 't-mode__tools', this.modeEl);

    // the dock: building is the main action, in the middle
    const nav = h('nav', 't-nav', this.root);
    const tabs: [Tab, string, string][] = [
      ['market', 'Рынок', NAV_SVG.market],
      ['city', 'Деревня', NAV_SVG.city],
      ['build', 'Стройка', UI_SVG.hammer],
      ['land', 'Земля', UI_SVG.land],
      ['profile', 'Профиль', NAV_SVG.profile],
    ];
    for (const [id, label, icon] of tabs) {
      const b = btn(nav, id === 'build' ? 't-nav__main' : '', `<span class="t-nav__ic">${icon}</span><span>${label}</span>`, () => {
        haptic.select();
        this.onTab?.(id);
      });
      b.dataset.tab = id;
      this.navBtns.set(id, b);
    }
    this.setTab('map');

    this.toastEl = h('div', 't-toast', this.root);
    this.toastEl.setAttribute('role', 'status');
  }

  show(): void {
    this.root.classList.add('is-on');
  }

  /** The nav button of a tab (the tutorial points at it). */
  navButton(t: Tab): HTMLButtonElement | undefined {
    return this.navBtns.get(t);
  }

  setTab(t: Tab): void {
    this.tab = t;
    for (const [id, b] of this.navBtns) b.classList.toggle('is-on', id === t);
  }

  setBadge(t: Tab, n: number): void {
    const b = this.navBtns.get(t);
    if (!b) return;
    let badge = b.querySelector('.badge') as HTMLElement | null;
    if (!n) {
      badge?.remove();
      return;
    }
    badge ??= h('span', 'badge', b);
    badge.textContent = String(n);
  }

  setBuilders(busy: number, total: number): void {
    this.buildersEl.textContent = `${total - busy}/${total}`;
    this.buildersEl.parentElement!.classList.toggle('is-busy', busy >= total);
  }

  /** Show the action bar for a selected thing. */
  showActions(title: string, sub: string, buttons: ActButton[]): void {
    this.actTitle.textContent = title;
    this.actSub.textContent = sub;
    this.actSub.hidden = !sub;
    this.actRow.replaceChildren();
    for (const b of buttons) {
      const el = btn(this.actRow, `t-actbtn is-${b.kind ?? 'info'}`, `<span class="t-actbtn__ic">${b.icon}</span><span class="t-actbtn__l">${b.label}</span>`, () => {
        haptic.tap();
        b.onClick();
      });
      if (b.sub) h('span', 't-actbtn__sub', el).innerHTML = b.sub;
      if (b.act) el.dataset.act = b.act;
      el.disabled = !!b.disabled;
    }
    this.actEl.classList.add('is-open');
    this.root.classList.add('has-act');
  }

  hideActions(): void {
    this.actEl.classList.remove('is-open');
    this.root.classList.remove('has-act');
  }

  get actionsOpen(): boolean {
    return this.actEl.classList.contains('is-open');
  }

  setTop(v: TopValues): void {
    this.badge.th.textContent = String(v.th);
    this.badge.name.textContent = v.name;
    this.badge.pop.textContent = `${num(v.pop)} / ${num(v.housing)}`;
    const m = Math.round(v.happiness);
    this.badge.mood.textContent = `${m}%`;
    this.badge.mood.className = `t-mood ${m >= 75 ? 'good' : m >= 50 ? 'ok' : 'bad'}`;
    for (const [r, g] of this.gauges) {
      const val = v.res[r];
      const cap = Math.max(1, v.cap[r]);
      g.v.textContent = num(val);
      g.fill.style.transform = `scaleX(${Math.min(1, val / cap).toFixed(3)})`;
      g.el.classList.toggle('is-full', val >= cap * 0.98);
      g.el.title = `${num(val)} из ${num(cap)} · ${perHour(v.perHour[r] ?? 0)}`;
    }
    this.crystals.textContent = num(v.crystals);
  }

  // ---------------------------------------------------------- sheet
  openSheet(s: Screen): void {
    this.closeMode();
    this.hideActions();
    this.screen?.dispose?.();
    this.screen = s;
    this.sheetTitle.textContent = s.title;
    this.sheetSub.textContent = s.sub ?? '';
    this.sheetSub.hidden = !s.sub;
    this.sheetBody.replaceChildren();
    this.sheetBody.scrollTop = 0;
    s.mount(this.sheetBody);
    this.sheetEl.classList.add('is-open');
    this.root.classList.add('has-sheet');
    setBack(() => this.closeSheet());
  }

  setSheetTitle(title: string, sub?: string): void {
    this.sheetTitle.textContent = title;
    this.sheetSub.textContent = sub ?? '';
    this.sheetSub.hidden = !sub;
  }

  closeSheet(): void {
    if (!this.screen) return;
    this.screen.dispose?.();
    this.screen = null;
    this.sheetEl.classList.remove('is-open');
    this.root.classList.remove('has-sheet');
    setBack(null);
    if (this.tab !== 'map') this.onTab?.('map');
  }

  get sheetOpen(): boolean {
    return !!this.screen;
  }

  refresh(): void {
    this.screen?.update?.();
  }

  // ---------------------------------------------------------- mode bar
  openMode(title: string, onClose: () => void): void {
    this.hideActions();
    this.screen?.dispose?.();
    this.screen = null;
    this.sheetEl.classList.remove('is-open');
    this.root.classList.remove('has-sheet');
    this.modeTitle.textContent = title;
    this.modeMsg.textContent = '';
    this.modeTools.replaceChildren();
    this.modeClose = onClose;
    this.modeEl.classList.add('is-open');
    this.root.classList.add('has-mode');
    setBack(onClose);
  }

  closeMode(): void {
    if (!this.modeClose) return;
    this.modeClose = null;
    this.modeEl.classList.remove('is-open');
    this.root.classList.remove('has-mode', 'is-placing');
    setBack(null);
  }

  get modeOpen(): boolean {
    return !!this.modeClose;
  }

  // ---------------------------------------------------------- toast
  toast(msg: string, bad = false): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.toggle('bad', bad);
    this.toastEl.classList.add('is-on');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove('is-on'), 2600);
    if (bad) haptic.error();
  }
}
