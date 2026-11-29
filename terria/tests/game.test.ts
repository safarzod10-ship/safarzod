import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fromB64, getBit, toB64 } from '../src/game/bits.ts';
import { BUILDINGS, BUILD_ORDER, TOWNHALL } from '../src/game/config.ts';
import { driftRef, partialTotal } from '../src/game/market.ts';
import {
  advance,
  applyAction,
  buildingCost,
  builderCount,
  cutBits,
  cutCost,
  finishCost,
  treeAt,
  cityStats,
  decodeMask,
  landCost,
  maxLevelAt,
  migrateCity,
  newCity,
  ownedBits,
  placementError,
  townhallCost,
  type RegionMask,
} from '../src/game/rules.ts';
import type { RegionMaskDTO } from '../src/game/types.ts';

const HOUR = 3_600_000;
const maskPath = 'public/regions/0.json';
const haveMasks = existsSync(maskPath);

function mask(id = 0): RegionMask {
  return decodeMask(JSON.parse(readFileSync(`public/regions/${id}.json`, 'utf8')) as RegionMaskDTO);
}

/** First free owned spot for a building of type t. */
function spot(c: ReturnType<typeof newCity>, m: RegionMask, t: keyof typeof BUILDINGS): { x: number; y: number } | null {
  for (let y = m.y0; y < m.y0 + m.h; y++)
    for (let x = m.x0; x < m.x0 + m.w; x++) if (!placementError(c, m, t, x, y)) return { x, y };
  return null;
}

describe('bits', () => {
  it('round-trips base64', () => {
    const b = new Uint8Array([0, 1, 2, 250, 255, 7, 9]);
    for (let n = 0; n <= b.length; n++) expect([...fromB64(toB64(b.slice(0, n)))]).toEqual([...b.slice(0, n)]);
  });
});

describe.skipIf(!haveMasks)('city rules', () => {
  it('starts with ~1 % of the region, a town hall and a builder hut', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    expect(c.ownedCount / m.cells).toBeGreaterThan(0.007);
    expect(c.ownedCount / m.cells).toBeLessThan(0.015);
    const owned = ownedBits(c, m);
    const hall = c.buildings[0];
    const s = BUILDINGS.townhall.size;
    for (let y = hall.y; y < hall.y + s; y++) for (let x = hall.x; x < hall.x + s; x++) expect(getBit(owned, (y - m.y0) * m.w + (x - m.x0))).toBe(true);
    expect(c.buildings.filter((b) => b.t === 'builder' && b.lvl === 1).length).toBe(1);
    expect(builderCount(c)).toBe(1);
  });

  it('builds, finishes on time and produces', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    const p = spot(c, m, 'farm')!;
    expect(applyAction(c, { type: 'build', t: 'farm', ...p }, m, 0)).toEqual({ ok: true });
    expect(applyAction(c, { type: 'build', t: 'farm', ...p }, m, 0)).toEqual({ ok: false, error: 'too_many_buildings' });
    const wood0 = c.res.wood;
    advance(c, 3 * HOUR, m);
    expect(c.buildings.find((b) => b.t === 'farm')!.lvl).toBe(1);
    expect(c.res.wood).toBeGreaterThan(wood0);
  });

  it('respects builders, counts and the town hall', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    let ok = 0;
    for (let i = 0; i < 5; i++) {
      const p = spot(c, m, 'house');
      if (p && applyAction(c, { type: 'build', t: 'house', ...p }, m, 0).ok) ok++;
    }
    expect(ok).toBe(builderCount(c));
    // the treasury opens at town hall 2
    const p = spot(c, m, 'treasury')!;
    expect(applyAction(c, { type: 'build', t: 'treasury', ...p }, m, HOUR)).toEqual({ ok: false, error: 'locked' });
    // a decoration needs no builder and stands at once
    const q = spot(c, m, 'bench')!;
    c.thUntil = 0;
    c.buildings[2].until = 10 * HOUR;
    expect(applyAction(c, { type: 'build', t: 'bench', ...q }, m, HOUR)).toEqual({ ok: true });
    expect(c.buildings.at(-1)!.lvl).toBe(1);
  });

  it('caps offline production at 12 hours and storage', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    c.res.coins = 0;
    advance(c, 30 * 24 * HOUR, m);
    expect(c.pop).toBeGreaterThanOrEqual(8);
    const s = cityStats(c, m);
    expect(c.res.coins).toBeLessThanOrEqual(Math.min(s.cap.coins, s.income.net * 12) + 1);
  });

  it('moves a building to a free spot', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    const hut = c.buildings.find((b) => b.t === 'builder')!;
    const p = spot(c, m, 'builder')!;
    expect(applyAction(c, { type: 'move', id: hut.id, x: p.x, y: p.y }, m, 0)).toEqual({ ok: true });
    expect([hut.x, hut.y]).toEqual([p.x, p.y]);
    const hall = c.buildings[0];
    expect(applyAction(c, { type: 'move', id: hut.id, x: hall.x, y: hall.y }, m, 0)).toEqual({ ok: false, error: 'occupied' });
  });

  it('migrates a city of the first roster', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0) as unknown as Record<string, unknown> & { buildings: { t: string; lvl: number }[] };
    c.v = 1;
    c.extraBuilders = 1;
    c.res = { coins: 100, wood: 5, stone: 5, iron: 40, food: 10, goods: 2 };
    c.buildings = c.buildings.filter((b) => b.t !== 'builder');
    const hall = c.buildings[0] as unknown as { x: number; y: number };
    c.buildings.push({ id: 50, t: 'sawmill', x: hall.x + 4, y: hall.y, lvl: 2, until: 0 } as never, { id: 51, t: 'park', x: hall.x, y: hall.y + 4, lvl: 1, until: 0 } as never);
    const city = c as unknown as Parameters<typeof migrateCity>[0];
    expect(migrateCity(city, m)).toBe(true);
    expect(city.v).toBe(2);
    expect(Object.keys(city.res).sort()).toEqual(['coins', 'stone', 'wood']);
    expect(city.res.coins).toBeGreaterThan(100 + 40 * 1.8);
    expect(city.buildings.some((b) => (b.t as string) === 'sawmill')).toBe(false);
    expect(city.buildings.some((b) => b.t === 'square')).toBe(true);
    expect(city.buildings.filter((b) => b.t === 'builder').length).toBe(2);
    expect(builderCount(city)).toBe(2);
  });
  it('trees block building until a builder cuts them, and pay wood back', () => {
    // a region with forest in its starter plot
    let m: RegionMask | null = null;
    let c: ReturnType<typeof newCity> | null = null;
    let tree = -1;
    for (let id = 0; id < 1000 && tree < 0; id++) {
      const mm = mask(id);
      const cc = newCity(id, 'Тест', mm, 0);
      const owned = ownedBits(cc, mm);
      const cut = cutBits(cc, mm);
      for (let i = 0; i < mm.w * mm.h; i++)
        if (getBit(owned, i) && treeAt(mm, cut, i)) {
          m = mm;
          c = cc;
          tree = i;
          break;
        }
    }
    expect(tree).toBeGreaterThanOrEqual(0);
    const x = (tree % m!.w) + m!.x0;
    const y = Math.floor(tree / m!.w) + m!.y0;
    expect(placementError(c!, m!, 'bench', x, y)).toBe('trees');
    expect(applyAction(c!, { type: 'build', t: 'bench', x, y }, m!, 0)).toEqual({ ok: false, error: 'trees' });
    const wood0 = c!.res.wood;
    const coins0 = c!.res.coins;
    expect(applyAction(c!, { type: 'cut', i: tree }, m!, 0)).toEqual({ ok: true });
    expect(c!.res.coins).toBe(coins0 - cutCost(c!).coins!);
    // the one builder is busy cutting
    expect(applyAction(c!, { type: 'cut', i: tree }, m!, 0)).toEqual({ ok: false, error: 'busy' });
    advance(c!, 60_000, m!);
    expect(treeAt(m!, cutBits(c!, m!), tree)).toBe(false);
    expect(c!.res.wood).toBeGreaterThan(wood0);
    expect(applyAction(c!, { type: 'build', t: 'bench', x, y }, m!, 60_000)).toEqual({ ok: true });
  });

  it('finishes a construction at once for crystals', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    const p = spot(c, m, 'mine')!;
    expect(applyAction(c, { type: 'build', t: 'mine', ...p }, m, 0)).toEqual({ ok: true });
    const mine = c.buildings.at(-1)!;
    expect(applyAction(c, { type: 'finish', id: mine.id }, m, 1000)).toEqual({ ok: false, error: 'no_crystals' });
    c.crystals = 50;
    expect(applyAction(c, { type: 'finish', id: mine.id }, m, 1000)).toEqual({ ok: true });
    expect(mine.lvl).toBe(1);
    expect(c.crystals).toBeLessThan(50);
    expect(finishCost(24 * 3_600_000)).toBeGreaterThan(150);
    expect(finishCost(60_000)).toBe(1);
  });

  it('sells land only next to the city', () => {
    const m = mask();
    const c = newCity(0, 'Тест', m, 0);
    const owned = ownedBits(c, m);
    // a free buildable cell touching the plot
    let edge = -1;
    let far = -1;
    for (let i = 0; i < m.w * m.h && (edge < 0 || far < 0); i++) {
      if (!getBit(m.build, i) || getBit(owned, i)) continue;
      const x = i % m.w;
      const touch = (x > 0 && getBit(owned, i - 1)) || (x < m.w - 1 && getBit(owned, i + 1)) || getBit(owned, i - m.w) || getBit(owned, i + m.w);
      if (touch && edge < 0) edge = i;
      if (!touch && far < 0 && Math.abs((i - (i % m.w)) / m.w - (m.hall.y - m.y0)) > 20) far = i;
    }
    expect(applyAction(c, { type: 'land', cells: [far], pay: 'coins' }, m, 0)).toEqual({ ok: false, error: 'not_adjacent' });
    const before = c.res.coins;
    expect(applyAction(c, { type: 'land', cells: [edge], pay: 'coins' }, m, 0)).toEqual({ ok: true });
    expect(before - c.res.coins).toBe(landCost(c.ownedCount - 1, m.cells, 1));
  });
});

describe('balance tables', () => {
  it('every type has ten town hall columns and never lowers a limit', () => {
    for (const t of Object.keys(BUILDINGS) as (keyof typeof BUILDINGS)[]) {
      const d = BUILDINGS[t];
      expect(d.lvl.length, t).toBe(10);
      expect(d.count.length, t).toBe(10);
      for (let i = 1; i < 10; i++) {
        expect(d.lvl[i], t).toBeGreaterThanOrEqual(d.lvl[i - 1]);
        expect(d.count[i], t).toBeGreaterThanOrEqual(d.count[i - 1]);
      }
      expect(Math.max(...d.lvl), t).toBe(d.maxLevel);
    }
  });
  it('the town hall upgrade always fits into the storage you can build by then', () => {
    for (let th = 1; th < TOWNHALL.maxLevel; th++) {
      const cost = townhallCost(th);
      // the best storage at this town hall: every treasury / warehouse at its max level
      const cap = { coins: TOWNHALL.coinCap[th - 1], wood: TOWNHALL.matCap[th - 1] };
      for (const t of ['treasury', 'warehouse'] as const) {
        const d = BUILDINGS[t];
        const lvl = maxLevelAt(t, th);
        if (lvl < 1) continue;
        const k = [1, 2, 4, 8, 14, 22, 34, 52, 78, 110][lvl - 1] * d.count[th - 1];
        cap.coins += (d.cap?.coins ?? 0) * k;
        cap.wood += (d.cap?.wood ?? 0) * k;
      }
      expect(cost.coins!, `th${th} coins`).toBeLessThanOrEqual(cap.coins);
      expect(cost.wood!, `th${th} wood`).toBeLessThanOrEqual(cap.wood);
      for (const t of BUILD_ORDER) {
        const lvl = maxLevelAt(t, th);
        if (lvl < 1) continue;
        const c = buildingCost(t, lvl);
        expect(c.coins ?? 0, `${t} L${lvl} at th${th}`).toBeLessThanOrEqual(cap.coins);
        expect(Math.max(c.wood ?? 0, c.stone ?? 0), `${t} L${lvl} at th${th}`).toBeLessThanOrEqual(cap.wood);
      }
    }
  });

});

describe('market maths', () => {
  it('never lets one trade move the price far', () => {
    expect(driftRef('wood', 1, 0.0002, 5000)).toBeGreaterThan(0.75);
    expect(driftRef('wood', 1, 1000, 5000)).toBeLessThan(1.35);
  });
  it('splits escrow without creating coins', () => {
    let left = 1;
    let paid = 0;
    for (let i = 0; i < 5000; i += 1000) paid += partialTotal(1, 5000, 1000);
    left -= paid;
    expect(left).toBeGreaterThanOrEqual(0);
  });
});
