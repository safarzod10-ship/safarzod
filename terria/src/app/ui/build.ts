/** «Стройка»: the catalogue of buildings, plus the way into expanding land. */
import { BUILD_ORDER, BUILDINGS, type BuildingDef, type BuildingType } from '../../game/config.ts';
import {
  buildHours,
  buildingCost,
  builderCount,
  busyBuilders,
  countOf,
  crystalPrice,
  isInstant,
  landPrice,
  maxCountAt,
  unlockTh,
} from '../../game/rules.ts';
import type { CityState } from '../../game/types.ts';
import { duration, h, int, num } from '../dom.ts';
import { UI_SVG } from '../icons.ts';
import { haptic } from '../tg.ts';
import { thumbnail } from '../city/atlas.ts';
import type { Game } from '../context.ts';
import { costLine } from './bits.ts';
import type { Screen } from './shell.ts';

type Cat = 'all' | 'living' | 'production' | 'storage' | 'service' | 'decor';
const CATS: [Cat, string][] = [
  ['all', 'Все'],
  ['living', 'Жильё'],
  ['production', 'Добыча'],
  ['storage', 'Хранилища'],
  ['service', 'Службы'],
  ['decor', 'Украшения'],
];
const inCat = (d: BuildingDef, cat: Cat): boolean => cat === 'all' || d.category === cat || (cat === 'service' && d.category === 'core');

export function effectText(def: BuildingDef): string {
  if (def.housing) return `${def.housing} жителей · налоги`;
  if (def.out) {
    const parts: string[] = [];
    if (def.out.coins) parts.push(`${num(def.out.coins)} монет/ч`);
    if (def.out.wood) parts.push(`${num(def.out.wood)} дерева/ч`);
    if (def.out.stone) parts.push(`${num(def.out.stone)} камня/ч`);
    return parts.join(', ');
  }
  if (def.cap?.coins) return `хранит ${num(def.cap.coins)} монет`;
  if (def.cap?.wood) return `хранит ${num(def.cap.wood)} дерева и камня`;
  if (def.care) return `лечит ${def.care} жителей`;
  if (def.edu) return `учит ${def.edu} жителей`;
  if (def.orders) return 'открывает биржу';
  if (def.joy) return `+${def.joy} к настроению`;
  if (def.size === 1 && def.category === 'core') return '+1 строитель';
  return '';
}

/** The next town hall level that allows one more of `t`, or 0. */
function moreAt(t: BuildingType, c: CityState): number {
  const have = countOf(c, t);
  for (let th = c.th + 1; th <= 10; th++) if (maxCountAt(t, th) > have) return th;
  return 0;
}

export function buildScreen(g: Game): Screen {
  let cat: Cat = 'all';
  let plates: HTMLElement;
  let builders: HTMLElement;
  const buildersText = (c: CityState): string =>
    `Строители: ${busyBuilders(c, g.store.now())} из ${builderCount(c)} заняты · ${int(c.res.coins)} монет`;
  const render = (): void => {
    const c = g.store.city;
    if (!c) return;
    plates.replaceChildren();
    const m = g.store.mask!;
    // the first plate is always "more land"
    if (cat === 'all') {
      const ex = h('button', 't-plate expand', plates);
      ex.type = 'button';
      ex.innerHTML = UI_SVG.expand;
      const t = h('div', '', ex);
      h('b', '', t, 'Расширить землю');
      h('small', '', t, `${Math.round((c.ownedCount / m.cells) * 1000) / 10}% участка · клетка 16×16 м от ${num(Math.ceil(landPrice(c.ownedCount, m.cells)))} монет`);
      ex.addEventListener('click', () => {
        haptic.tap();
        g.startExpand();
      });
    }
    const types = BUILD_ORDER.filter((t) => inCat(BUILDINGS[t], cat));
    // what can be built now first, then the full ones, then the locked ones by the town hall that opens them
    const rank = (t: BuildingType): number => (c.th < unlockTh(t) ? 100 + unlockTh(t) : countOf(c, t) >= maxCountAt(t, c.th) ? 50 : 0);
    types.sort((a, b) => rank(a) - rank(b) || BUILD_ORDER.indexOf(a) - BUILD_ORDER.indexOf(b));
    for (const t of types) {
      const d = BUILDINGS[t];
      const opens = unlockTh(t);
      const locked = c.th < opens;
      const have = countOf(c, t);
      const max = maxCountAt(t, c.th);
      const full = !locked && have >= max;
      const p = h('button', `t-plate${locked || full ? ' is-locked' : ''}`, plates);
      p.type = 'button';
      p.appendChild(thumbnail(t, 1, 92));
      h('b', '', p, d.name);
      h('small', '', p, `${effectText(d)} · ${d.size}×${d.size}`);
      if (locked) {
        h('span', 'lock', p, `Ратуша ${opens}`);
        p.addEventListener('click', () => g.shell.toast(`Откроется на ратуше ${opens} уровня`));
        continue;
      }
      if (max > 1 || have > 0) h('small', '', p, `Построено ${have} из ${max}`);
      if (full) {
        const next = moreAt(t, c);
        h('span', 'lock', p, next ? `Ещё на ратуше ${next}` : 'Все построены');
        p.addEventListener('click', () =>
          g.shell.toast(next ? `Ещё ${d.name.toLowerCase()} можно будет поставить на ратуше ${next} уровня` : `${d.name}: построены все`),
        );
        continue;
      }
      const crystals = crystalPrice(c, t);
      costLine(p, buildingCost(t, 1), c, crystals || undefined);
      if (!isInstant(t)) h('small', '', p, `Стройка ${duration(buildHours(t, 1) * 3_600_000)}`);
      p.addEventListener('click', () => {
        haptic.tap();
        g.startBuild(t);
      });
    }
    builders.textContent = buildersText(c);
  };
  return {
    title: 'Стройка',
    sub: 'Выберите здание и место на своей земле',
    mount(body) {
      const cats = h('div', 't-cats', body);
      for (const [id, label] of CATS) {
        const b = h('button', id === cat ? 'is-on' : '', cats, label);
        b.type = 'button';
        b.addEventListener('click', () => {
          cat = id;
          for (const x of cats.children) x.classList.toggle('is-on', x === b);
          render();
        });
      }
      builders = h('p', 't-note', body);
      plates = h('div', 't-plates', body);
      render();
    },
    update() {
      const c = g.store.city;
      if (c) builders.textContent = buildersText(c);
    },
  };
}
