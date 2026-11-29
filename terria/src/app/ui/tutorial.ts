/**
 * The first-steps tutorial: the builder talks the new mayor through the first
 * buildings, the town hall and the first plot of land. Each step watches the
 * game state and moves on by itself; the button, plate or map spot to press is
 * lit up with a ring and a tapping hand. Nothing is blocked: the player may do
 * things in any order, the tutorial just follows.
 */
import type { BuildingType } from '../../game/config.ts';
import { getBit } from '../../game/bits.ts';
import { busyBuilders, builderCount, cutBits } from '../../game/rules.ts';
import type { CityState } from '../../game/types.ts';
import { thumbnail } from '../city/atlas.ts';
import { btn, duration, h } from '../dom.ts';
import type { Mode, TerriaGame } from '../game.ts';
import { haptic } from '../tg.ts';

const KEY = 'terria-tutorial-v2';

interface Step {
  title: string;
  text: (c: CityState) => string;
  /** the element to light up, or null */
  target?: () => Element | null;
  /** true: the step ends with the button in the bubble */
  next?: string;
  done?: (c: CityState) => boolean;
}

const HAND =
  '<svg viewBox="0 0 48 48" class="t-tut__hand"><path d="M19 6c2 0 3.5 1.6 3.5 3.6V22l1.6-.4c1.8-.4 3.6.6 4.2 2.3l.2.6 1.2-.2c2-.3 3.8 1 4.2 3l.1.4c1.9-.2 3.7 1.1 4 3l.6 5.4c.5 4.6-2.5 8.8-7 9.8l-3.7.8c-3.3.7-6.7-.5-8.8-3.1L9.6 31.4c-1.1-1.4-.9-3.4.4-4.6 1.4-1.2 3.4-1.1 4.6.2l1 1.1V9.6C15.6 7.6 17 6 19 6z" fill="#fff6e0" stroke="#2a1c08" stroke-width="2.2" stroke-linejoin="round"/></svg>';

function readSaved(): { step: number; owned: number; felled?: number } | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null') as { step: number; owned: number; felled?: number } | null;
  } catch {
    return null; // no storage
  }
}

export class Tutorial {
  private readonly g: TerriaGame;
  private root: HTMLElement | null = null;
  private shade!: HTMLElement;
  private ring!: HTMLElement;
  private hand!: HTMLElement;
  private card!: HTMLElement;
  private titleEl!: HTMLElement;
  private textEl!: HTMLElement;
  private nextBtn!: HTMLButtonElement;
  private stepsEl!: HTMLElement;
  private step = 0;
  private timer = 0;
  private readonly steps: Step[];
  private startOwned = 0;
  private startCut = 0;
  private scrolledTo: Element | null = null;

  constructor(g: TerriaGame) {
    this.g = g;
    const has = (c: CityState, t: BuildingType): boolean => c.buildings.some((b) => b.t === t);
    const built = (c: CityState, t: BuildingType): boolean => c.buildings.some((b) => b.t === t && b.lvl >= 1);
    const mode = (): Mode => this.g.currentMode;
    const nav = (t: Parameters<TerriaGame['shell']['navButton']>[0]) => (): Element | null => this.g.shell.navButton(t) ?? null;
    /** Stroika -> plate -> place: points at whatever comes next for building `t`. */
    const buildPath = (t: BuildingType) => (): Element | null => {
      const m = mode();
      if (m.kind === 'build' && m.t === t) return document.querySelector('.t-confirm .ok');
      if (this.g.shell.tab === 'build' && this.g.shell.sheetOpen) return document.querySelector(`.t-plate[data-t="${t}"]`);
      return this.g.shell.navButton('build') ?? null;
    };
    this.steps = [
      {
        title: 'Привет, мэр!',
        text: () =>
          'Я строитель Тимофей. Это твоя земля, а вокруг лежит туман: дальние края откроются позже. Давай заложим деревню!',
        next: 'Поехали',
      },
      {
        title: 'Сначала — дом',
        text: () => {
          const m = mode();
          if (m.kind === 'build') return 'Двигай дом пальцем: зелёная рамка — можно ставить, красная — занято. Потом жми зелёную галочку.';
          if (this.g.shell.tab === 'build' && this.g.shell.sheetOpen) return 'Выбери «Жилой дом». В домах живут жители — они платят налоги.';
          return 'Нажми на молот внизу: там все здания.';
        },
        target: buildPath('house'),
        done: (c) => has(c, 'house'),
      },
      {
        title: 'Стройка идёт',
        text: (c) => {
          const b = c.buildings.find((x) => x.t === 'house');
          const left = b && b.until ? b.until - this.g.store.now() : 0;
          return `Видишь таймер над домом? Одна хижина строителя — одна стройка за раз.${left > 0 ? ` Осталось ${duration(left)}.` : ''}`;
        },
        done: (c) => built(c, 'house'),
      },
      {
        title: 'Шахта — это монеты',
        text: () =>
          mode().kind === 'build'
            ? 'Поставь шахту рядом и жми галочку. Вагонетки повезут золото в казну.'
            : 'Теперь шахта: она добывает монеты. Стройка → «Шахта».',
        target: buildPath('mine'),
        done: (c) => has(c, 'mine'),
      },
      {
        title: 'Деревья мешают стройке',
        text: (c) => {
          if (this.g.currentSelectedTree() !== null)
            return busyBuilders(c, this.g.store.now()) >= builderCount(c)
              ? 'Строитель ещё занят — через пару секунд жми «Срубить».'
              : 'Жми «Срубить»: строитель уберёт дерево, а ты получишь дерево для стройки. Иногда под деревом находят кристаллы!';
          return 'Там, где стоят деревья, строить нельзя. Нажми на подсвеченное дерево.';
        },
        target: () => (this.g.currentSelectedTree() !== null ? document.querySelector('[data-act="cut"]') : this.g.treeHint(true)),
        done: (c) => (c.cutting?.length ?? 0) > 0 || this.treesCut(c) > this.startCut || !this.g.hasOwnTrees(),
      },
      {
        title: 'Ферма — дерево и камень',
        text: (c) => {
          if (busyBuilders(c, this.g.store.now()) >= builderCount(c) && !has(c, 'farm'))
            return 'Строитель занят шахтой — подожди пару секунд. Потом поставь ферму: она даёт дерево и камень для стройки.';
          if (!has(c, 'farm') && !this.g.hasRoomFor('farm'))
            return 'Ферме нужно 4×4 свободных клетки. Сруби ещё деревьев рядом (нажми на дерево → «Срубить») или купи землю.';
          return mode().kind === 'build' ? 'Ферма большая, 4×4 клетки. Найди ей место и жми галочку.' : 'Ферма даёт дерево и камень. Стройка → «Ферма».';
        },
        target: () => {
          const c = this.g.store.city;
          if (c && !has(c, 'farm') && !this.g.hasRoomFor('farm') && mode().kind === 'none') {
            if (this.g.currentSelectedTree() !== null) return document.querySelector('[data-act="cut"]');
            return this.g.treeHint(true);
          }
          return buildPath('farm')();
        },
        done: (c) => has(c, 'farm'),
      },
      {
        title: 'Твои запасы',
        text: () =>
          'Здесь монеты, дерево и камень. Полоска под числом — сколько места в казне и на складе. Когда полно, добыча ждёт: улучшай хранилища.',
        target: () => document.querySelector('.t-res'),
        next: 'Понятно',
      },
      {
        title: 'Ратуша — сердце деревни',
        text: (c) => {
          if (c.thUntil) return 'Ратуша растёт! Пока она строится, займёмся землёй.';
          if (this.g.shell.tab === 'city' && this.g.shell.sheetOpen)
            return busyBuilders(c, this.g.store.now()) >= builderCount(c)
              ? 'Строитель ещё занят — как освободится, жми «Улучшить ратушу».'
              : 'Жми «Улучшить ратушу»: откроются казна, почта и новые уровни зданий.';
          return 'Открой «Деревня» внизу — там ратуша и всё о жителях.';
        },
        target: () => (this.g.shell.tab === 'city' && this.g.shell.sheetOpen ? document.querySelector('[data-act="townhall"]') : nav('city')()),
        done: (c) => c.th >= 2 || c.thUntil > 0,
      },
      {
        title: 'Больше земли',
        text: () => {
          const m = mode();
          if (m.kind === 'expand')
            return m.picked ? 'Жми «Купить» — и туман над участком рассеется.' : 'Выбери участок с ценником рядом со своей землёй.';
          return 'Места станет мало. Нажми «Земля» внизу и купи участок рядом.';
        },
        target: () => {
          const m = mode();
          if (m.kind === 'expand') return m.picked ? document.querySelector('[data-act="buy-coins"]') : document.querySelector('.t-tag');
          return nav('land')();
        },
        done: (c) => c.ownedCount > this.startOwned,
      },
      {
        title: 'Деревня заработала!',
        text: () =>
          'Дальше сам: копи ресурсы, улучшай ратушу и здания, ставь украшения — жители станут веселее. На ратуше 5 откроется весь мир с соседями.',
        next: 'Играть',
      },
    ];
  }

  /** Start (or resume) the tutorial. `fresh`: a city founded right now. */
  begin(fresh: boolean): void {
    const saved = readSaved();
    const c = this.g.store.city;
    if (!c) return;
    if (saved && saved.step >= this.steps.length) return;
    // an older village that never saw this tutorial: skip it
    if (!saved && !fresh && c.actions > 6) return;
    this.step = saved?.step ?? 0;
    this.startOwned = saved?.owned ?? c.ownedCount;
    this.startCut = saved?.felled ?? this.treesCut(c);
    this.mount();
    this.update();
  }

  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify({ step: this.step, owned: this.startOwned, felled: this.startCut }));
    } catch {
      /* ignore */
    }
  }

  private mount(): void {
    if (this.root) return;
    const root = h('div', 't-tut', this.g.shell.root);
    this.shade = h('div', 't-tut__shade', root);
    this.ring = h('div', 't-tut__ring', root);
    this.hand = h('div', '', root);
    this.hand.innerHTML = HAND;
    this.card = h('div', 't-tut__card at-top', root);
    const face = h('div', 't-tut__face', this.card);
    face.appendChild(thumbnail('builder', 1, 92));
    const bubble = h('div', 't-tut__bubble', this.card);
    this.titleEl = h('b', '', bubble);
    this.textEl = h('p', '', bubble);
    const row = h('div', 't-tut__row', bubble);
    const skip = btn(row, 't-tut__skip', 'Пропустить обучение', () => this.finish());
    skip.type = 'button';
    this.stepsEl = h('span', 't-tut__steps', row);
    this.nextBtn = btn(row, 't-btn sm', 'Далее', () => {
      haptic.tap();
      this.advance();
    });
    this.root = root;
    // keep the ring on its target while sheets slide and the camera moves
    this.timer = window.setInterval(() => this.update(), 250);
  }

  private advance(): void {
    this.step++;
    this.save();
    if (this.step >= this.steps.length) this.finish();
    else this.update();
  }

  /** Trees cut on the player's land so far. */
  private treesCut(c: CityState): number {
    const m = this.g.store.mask;
    if (!m || !c.cut) return 0;
    const cut = cutBits(c, m);
    let n = 0;
    for (let i = 0; i < m.w * m.h; i++) if (getBit(m.tree, i) && getBit(cut, i)) n++;
    return n;
  }

  private finish(): void {
    this.g.treeHint(false);
    this.step = this.steps.length;
    this.save();
    window.clearInterval(this.timer);
    this.root?.remove();
    this.root = null;
  }

  /** Re-check the current step against the game state and redraw. */
  update(): void {
    if (!this.root) return;
    const c = this.g.store.city;
    if (!c) return;
    // skip every step that is already done
    let moved = false;
    while (this.step < this.steps.length) {
      const s = this.steps[this.step];
      if (!s.done || !s.done(c)) break;
      this.step++;
      moved = true;
    }
    if (moved) {
      haptic.ok();
      this.save();
    }
    if (this.step >= this.steps.length) return this.finish();
    const s = this.steps[this.step];
    if (s.title !== 'Деревья мешают стройке' && s.title !== 'Ферма — дерево и камень') this.g.treeHint(false);
    this.titleEl.textContent = s.title;
    this.textEl.textContent = s.text(c);
    this.stepsEl.textContent = `${this.step + 1} из ${this.steps.length}`;
    this.nextBtn.hidden = !s.next;
    if (s.next) this.nextBtn.textContent = s.next;
    // light up the target
    const el = s.target?.() ?? null;
    // a target inside a scrolled sheet: bring it into view once
    if (el instanceof HTMLElement && el !== this.scrolledTo && el.closest('.t-sheet__body')) {
      this.scrolledTo = el;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    const box = el instanceof HTMLElement && el.offsetParent !== null ? el.getBoundingClientRect() : null;
    const rootBox = this.root.getBoundingClientRect();
    const showShade = !!box && !!s.next;
    this.shade.classList.toggle('is-on', showShade);
    this.ring.hidden = !box;
    this.hand.hidden = !box || !!s.next;
    if (box) {
      const pad = 6;
      const x = box.left - rootBox.left - pad;
      const y = box.top - rootBox.top - pad;
      const w = box.width + pad * 2;
      const hh = box.height + pad * 2;
      for (const e of [this.shade, this.ring]) {
        e.style.left = `${x}px`;
        e.style.top = `${y}px`;
        e.style.width = `${w}px`;
        e.style.height = `${hh}px`;
        e.style.borderRadius = getComputedStyle(el as HTMLElement).borderRadius || '18px';
      }
      const svg = this.hand.firstElementChild as HTMLElement;
      svg.style.left = `${x + w / 2}px`;
      svg.style.top = `${y + hh * 0.62}px`;
    }
    // the bubble goes where the target is not
    const targetHigh = !!box && box.top + box.height / 2 < rootBox.height * 0.45;
    const below = targetHigh && !this.g.shell.sheetOpen;
    this.card.classList.toggle('at-top', !below);
    this.card.classList.toggle('at-bottom', below);
  }

  destroy(): void {
    window.clearInterval(this.timer);
    this.root?.remove();
    this.root = null;
  }
}
