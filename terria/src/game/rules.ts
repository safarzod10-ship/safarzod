/**
 * The rules of a city: economy over time and every action a mayor can take.
 * Pure and deterministic. The server runs it as the authority; the client runs
 * the same code to predict and to explain (costs, timers, requirements).
 *
 * All functions mutate the CityState they are given; clone first when you
 * need the old one (structuredClone).
 */
import { fromB64, getBit, newBits, setBit, toB64 } from './bits.ts';
import {
  BUILDER_HUTS,
  BUILDINGS,
  CAP_LEVEL,
  CUT,
  FINISH,
  DECOR_HOURS,
  ECONOMY,
  LAND,
  LEVEL_COST,
  LEVEL_HOURS,
  LEVEL_OUT,
  NAME,
  REFERENCE_REGION_CELLS,
  RESOURCES,
  START,
  TOWNHALL,
  type BuildingType,
  type Cost,
} from './config.ts';
import type { Action, ActionResult, Building, CityState, RegionMaskDTO, Stock } from './types.ts';

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export type { Cost };
/** Current CityState schema (v1: the first roster with sawmills, iron, food and goods). */
export const CITY_VERSION = 2;

// ---------------------------------------------------------------- region mask

export interface RegionMask {
  id: number;
  x0: number;
  y0: number;
  w: number;
  h: number;
  build: Uint8Array;
  wood: Uint8Array;
  /** cells with a standing tree (obstacles) */
  tree: Uint8Array;
  cells: number;
  start: RegionMaskDTO['start'];
  hall: RegionMaskDTO['hall'];
}

export function decodeMask(dto: RegionMaskDTO): RegionMask {
  const n = dto.w * dto.h;
  return {
    ...dto,
    build: fromB64(dto.build, (n + 7) >> 3),
    wood: fromB64(dto.wood, (n + 7) >> 3),
    tree: dto.tree ? fromB64(dto.tree, (n + 7) >> 3) : newBits(n),
  };
}

/** Index of a world cell in the region bbox, or -1 outside it. */
export function cellIndex(m: RegionMask, cx: number, cy: number): number {
  const x = cx - m.x0;
  const y = cy - m.y0;
  if (x < 0 || y < 0 || x >= m.w || y >= m.h) return -1;
  return y * m.w + x;
}
export function isRegionCell(m: RegionMask, cx: number, cy: number): boolean {
  const i = cellIndex(m, cx, cy);
  return i >= 0 && getBit(m.build, i);
}
export function ownedBits(c: CityState, m: RegionMask): Uint8Array {
  return fromB64(c.owned, (m.w * m.h + 7) >> 3);
}
export function isOwned(owned: Uint8Array, m: RegionMask, cx: number, cy: number): boolean {
  const i = cellIndex(m, cx, cy);
  return i >= 0 && getBit(owned, i);
}

/** Balance thresholds scale with the size of the region (bigger region, bigger city). */
export function regionScale(m: RegionMask): number {
  return m.cells / REFERENCE_REGION_CELLS;
}

// ---------------------------------------------------------------- new city

export function newCity(regionId: number, name: string, m: RegionMask, now: number): CityState {
  const owned = newBits(m.w * m.h);
  let count = 0;
  for (let y = m.start.y; y < m.start.y + m.start.h; y++)
    for (let x = m.start.x; x < m.start.x + m.start.w; x++) {
      const i = cellIndex(m, x, y);
      if (i >= 0 && getBit(m.build, i)) {
        setBit(owned, i);
        count++;
      }
    }
  // the town hall footprint is always owned, even if the plot clipped water
  const hs = BUILDINGS.townhall.size;
  for (let y = m.hall.y; y < m.hall.y + hs; y++)
    for (let x = m.hall.x; x < m.hall.x + hs; x++) {
      const i = cellIndex(m, x, y);
      if (i >= 0 && !getBit(owned, i)) {
        setBit(owned, i);
        count++;
      }
    }
  const c: CityState = {
    v: CITY_VERSION,
    regionId,
    name: cleanName(name) ?? `Город ${regionId + 1}`,
    res: { ...START.res },
    crystals: START.crystals,
    pop: START.pop,
    th: 1,
    thUntil: 0,
    owned: toB64(owned),
    ownedCount: count,
    buildings: [{ id: 1, t: 'townhall', x: m.hall.x, y: m.hall.y, lvl: 1, until: 0 }],
    nextId: 2,
    tick: now,
    day: dayNumber(now),
    soldToday: {},
    crystalCellsToday: 0,
    ops: [],
    createdAt: now,
    actions: 0,
  };
  // the founders cleared the ground around the town hall; the rest of the plot keeps its trees
  const cut = newBits(m.w * m.h);
  for (let y = m.hall.y - 3; y < m.hall.y + hs + 3; y++)
    for (let x = m.hall.x - 3; x < m.hall.x + hs + 3; x++) {
      const i = cellIndex(m, x, y);
      if (i >= 0) setBit(cut, i);
    }
  c.cut = toB64(cut);
  placeHuts(c, m, 1);
  return c;
}

// ---------------------------------------------------------------- trees

export function cutBits(c: CityState, m: RegionMask): Uint8Array {
  return c.cut ? fromB64(c.cut, (m.w * m.h + 7) >> 3) : newBits(m.w * m.h);
}
/** A tree still stands in this cell (index into the region bbox). */
export function treeAt(m: RegionMask, cut: Uint8Array, i: number): boolean {
  return i >= 0 && getBit(m.tree, i) && !getBit(cut, i);
}
export function cutCost(c: CityState): Cost {
  return { coins: CUT.coinsPerTh * c.th };
}
/** What cutting the tree in cell i gives (the same for everyone: it depends only on the cell). */
export function cutReward(m: RegionMask, i: number): { wood: number; crystals: number } {
  let h = Math.imul(m.id + 1, 0x9e3779b1) ^ Math.imul(i + 7, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = (h ^ (h >>> 12)) >>> 0;
  return {
    wood: CUT.wood + (h % (CUT.woodSpread + 1)),
    crystals: ((h >>> 8) % CUT.crystalEvery === 0 ? 1 + ((h >>> 16) % 3) : 0),
  };
}
/** Crystals to finish what is left of a construction right now. */
export function finishCost(msLeft: number): number {
  if (msLeft <= 0) return 0;
  return Math.max(1, Math.ceil(Math.pow(msLeft / 60_000, FINISH.exp) * FINISH.k));
}
/** Clear every tree under a footprint (used when the game itself places something). */
function clearUnder(c: CityState, m: RegionMask, x: number, y: number, s: number): void {
  const cut = cutBits(c, m);
  for (let yy = y; yy < y + s; yy++)
    for (let xx = x; xx < x + s; xx++) {
      const i = cellIndex(m, xx, yy);
      if (i >= 0) setBit(cut, i);
    }
  c.cut = toB64(cut);
}

/** The free builder hut (and, for old cities, the builders bought before huts): next to the town hall. */
function placeHuts(c: CityState, m: RegionMask, want: number): void {
  while (countOf(c, 'builder') < want) {
    const p = freeSpot(c, m, 'builder');
    if (!p) return;
    c.buildings.push({ id: c.nextId++, t: 'builder', x: p.x, y: p.y, lvl: 1, until: 0 });
    clearUnder(c, m, p.x, p.y, 1);
  }
}

/** The free owned spot for `t` nearest to (cx, cy) (default: just outside the town hall). */
export function freeSpot(c: CityState, m: RegionMask, t: BuildingType, cx?: number, cy?: number): { x: number; y: number } | null {
  const hall = c.buildings.find((b) => b.t === 'townhall');
  const s = BUILDINGS[t].size;
  const ox = cx ?? (hall ? hall.x + BUILDINGS.townhall.size + 1 : m.hall.x);
  const oy = cy ?? (hall ? hall.y + 1 : m.hall.y);
  const owned = ownedBits(c, m);
  const occ = occupancy(c, m);
  let best: { x: number; y: number } | null = null;
  let bestD = Infinity;
  for (let y = m.y0; y <= m.y0 + m.h - s; y++)
    for (let x = m.x0; x <= m.x0 + m.w - s; x++) {
      const d = (x - ox) * (x - ox) + (y - oy) * (y - oy);
      if (d >= bestD) continue;
      if (!placementError(c, m, t, x, y, owned, occ)) {
        best = { x, y };
        bestD = d;
      }
    }
  return best;
}

/**
 * Bring an older city up to CITY_VERSION. v1 -> v2: the new roster. Removed
 * buildings (sawmill, quarry, shop, factory) are refunded in coins, park and
 * statue become square and monument, iron / food / goods are bought back at
 * the system price, crystal builders become builder huts. Returns true when
 * something changed.
 */
export function migrateCity(c: CityState, m: RegionMask): boolean {
  if (c.v >= CITY_VERSION) return false;
  const res = c.res as unknown as Record<string, number>;
  let coins = 0;
  // the old market paid 0.75 of the reference price: iron 2.5, food 0.75, goods 7
  coins += (res.iron ?? 0) * 2.5 * 0.75 + (res.food ?? 0) * 0.75 * 0.75 + (res.goods ?? 0) * 7 * 0.75;
  // old level-1 costs in coins (wood and stone counted 1:1); level n cost x[1, 3, 8, 20, 50]
  const OLD: Record<string, number> = { sawmill: 50, quarry: 55, shop: 145, factory: 1135 };
  const OLD_LEVEL = [1, 3, 8, 20, 50];
  const kept: Building[] = [];
  for (const b of c.buildings as unknown as { t: string; lvl: number; until: number; id: number; x: number; y: number }[]) {
    if (b.t in OLD) {
      let spent = 0;
      for (let l = 1; l <= b.lvl + (b.until ? 1 : 0); l++) spent += OLD[b.t] * (OLD_LEVEL[l - 1] ?? 50);
      coins += spent * 0.8;
      continue;
    }
    if (b.t === 'park') b.t = 'square';
    if (b.t === 'statue') b.t = 'monument';
    if (!(b.t in BUILDINGS)) continue;
    const d = BUILDINGS[b.t as BuildingType];
    if (b.lvl > d.maxLevel) b.lvl = d.maxLevel;
    if (b.lvl >= d.maxLevel) b.until = 0;
    kept.push(b as Building);
  }
  c.buildings = kept;
  c.res = { coins: Math.max(0, (res.coins ?? 0) + Math.floor(coins)), wood: Math.max(0, res.wood ?? 0), stone: Math.max(0, res.stone ?? 0) };
  const sold = c.soldToday as Record<string, number>;
  c.soldToday = { wood: sold.wood ?? 0, stone: sold.stone ?? 0 };
  placeHuts(c, m, 1 + Math.max(0, c.extraBuilders ?? 0));
  delete c.extraBuilders;
  c.v = CITY_VERSION;
  return true;
}

export function cleanName(raw: string): string | null {
  const s = raw.replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (s.length < NAME.min || s.length > NAME.max) return null;
  return s;
}

export const dayNumber = (ms: number): number => Math.floor(ms / DAY);

// ---------------------------------------------------------------- limits

/** Town hall level that opens the type. */
export function unlockTh(t: BuildingType): number {
  const i = BUILDINGS[t].lvl.findIndex((l) => l > 0);
  return i < 0 ? 99 : i + 1;
}
/** Max level of the type at town hall `th`. */
export function maxLevelAt(t: BuildingType, th: number): number {
  return BUILDINGS[t].lvl[Math.max(1, Math.min(10, th)) - 1] ?? 0;
}
/** How many of the type may stand at town hall `th`. */
export function maxCountAt(t: BuildingType, th: number): number {
  return BUILDINGS[t].count[Math.max(1, Math.min(10, th)) - 1] ?? 0;
}
export function countOf(c: CityState, t: BuildingType): number {
  let n = 0;
  for (const b of c.buildings) if (b.t === t) n++;
  return n;
}
/** Placed at once without a builder (decorations, builder huts). */
export function isInstant(t: BuildingType): boolean {
  const d = BUILDINGS[t];
  return d.category === 'decor' || t === 'builder';
}
/** Crystals for the next builder hut (the first is free), or null when all five stand. */
export function hutPrice(c: CityState): number | null {
  const n = countOf(c, 'builder');
  return n < BUILDER_HUTS.length ? BUILDER_HUTS[n] : null;
}
/** Crystal price of placing one more of `t` (0 = paid with resources). */
export function crystalPrice(c: CityState, t: BuildingType): number {
  if (t === 'builder') return hutPrice(c) ?? Infinity;
  return BUILDINGS[t].crystals ?? 0;
}
/** Why a new `t` cannot be placed right now (ignores the spot), or null. */
export function buildBlock(c: CityState, t: BuildingType, now: number): string | null {
  const d = BUILDINGS[t];
  if (!d || t === 'townhall') return 'unknown';
  if (maxLevelAt(t, c.th) < 1) return 'locked';
  if (countOf(c, t) >= maxCountAt(t, c.th)) return t === 'builder' ? 'already' : 'too_many_buildings';
  if (!isInstant(t) && busyBuilders(c, now) >= builderCount(c)) return 'no_builder';
  if (c.crystals < crystalPrice(c, t)) return 'no_crystals';
  if (!canAfford(c, buildingCost(t, 1))) return 'no_money';
  return null;
}

// ---------------------------------------------------------------- costs

export function buildingCost(t: BuildingType, toLevel: number): Cost {
  const d = BUILDINGS[t];
  const k = LEVEL_COST[toLevel - 1] ?? 1;
  const c: Cost = {};
  for (const r of RESOURCES) {
    const v = d.cost[r];
    if (v) c[r] = Math.round(v * k);
  }
  return c;
}

export function buildHours(t: BuildingType, toLevel: number): number {
  if (isInstant(t)) return DECOR_HOURS;
  const size = BUILDINGS[t].size;
  return (LEVEL_HOURS[toLevel - 1] ?? 1) * Math.sqrt((size * size) / 9);
}

export function townhallCost(th: number): Cost {
  const k = TOWNHALL.cost[th - 1];
  if (k === undefined) return {};
  const mat = Math.round(k * TOWNHALL.materials);
  return { coins: k, wood: mat, stone: Math.round(mat * 0.8) };
}

export interface Requirement {
  label: string;
  have: number;
  need: number;
  ok: boolean;
}

export function townhallRequirements(c: CityState, m: RegionMask): Requirement[] {
  if (c.th >= TOWNHALL.maxLevel) return [];
  const i = c.th - 1;
  const pop = TOWNHALL.pop[i];
  const share = c.ownedCount / m.cells;
  return [
    { label: 'Жители', have: Math.floor(c.pop), need: pop, ok: c.pop >= pop },
    { label: 'Земля, %', have: Math.floor(share * 1000) / 10, need: Math.round(TOWNHALL.land[i] * 1000) / 10, ok: share >= TOWNHALL.land[i] },
  ];
}

/** Price of the next cell when `owned` cells are already owned. */
export function landPrice(owned: number, total: number): number {
  const f = Math.min(1, owned / total);
  return LAND.base * (1 + LAND.k * Math.pow(f, LAND.g));
}
export function landCost(owned: number, total: number, n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += landPrice(owned + i, total);
  return Math.ceil(s);
}
export function landCrystals(owned: number, total: number, n: number): number {
  return Math.ceil(landCost(owned, total, n) / LAND.crystalRate);
}

export function canAfford(c: CityState, cost: Cost): boolean {
  for (const r of RESOURCES) if ((cost[r] ?? 0) > c.res[r] + 1e-9) return false;
  return true;
}
export function missing(c: CityState, cost: Cost): Cost {
  const m: Cost = {};
  for (const r of RESOURCES) {
    const d = (cost[r] ?? 0) - c.res[r];
    if (d > 1e-9) m[r] = Math.ceil(d);
  }
  return m;
}
/** Resources of `cost` that do not fit in the storage at all (upgrade the treasury / warehouse). */
export function overCap(cost: Cost, cap: Stock): Cost {
  const m: Cost = {};
  for (const r of RESOURCES) if ((cost[r] ?? 0) > cap[r] + 1e-9) m[r] = cost[r];
  return m;
}
function pay(c: CityState, cost: Cost): void {
  for (const r of RESOURCES) c.res[r] = Math.max(0, c.res[r] - (cost[r] ?? 0));
}

// ---------------------------------------------------------------- builders

/** One builder per finished builder hut. */
export function builderCount(c: CityState): number {
  let n = 0;
  for (const b of c.buildings) if (b.t === 'builder' && b.lvl >= 1) n++;
  return Math.max(1, n);
}
export function busyBuilders(c: CityState, now: number): number {
  let n = c.thUntil > now ? 1 : 0;
  for (const b of c.buildings) if (b.until > now && !isInstant(b.t)) n++;
  for (const j of c.cutting ?? []) if (j.until > now) n++;
  return n;
}
/** Highest level any building may reach at the current town hall (for summaries). */
export function maxBuildingLevel(c: CityState, t: BuildingType = 'house'): number {
  return maxLevelAt(t, c.th);
}

/** Open player-exchange orders the city may keep (0: no post yet, the exchange is closed). */
export function exchangeOrders(c: CityState): number {
  let n = 0;
  for (const b of c.buildings) if (b.t === 'post' && b.lvl >= 1) n = Math.max(n, (BUILDINGS.post.orders ?? 2) * b.lvl);
  return n;
}

// ---------------------------------------------------------------- economy

export interface CityStats {
  housing: number;
  care: number;
  joy: number;
  edu: number;
  /** storage per resource */
  cap: Stock;
  /** production per hour per resource (coins: every source together) */
  prod: Stock;
  happiness: number;
  /** coins per hour by source */
  income: { townhall: number; taxes: number; mines: number; net: number };
  /** share of citizens taught by schools, 0..1 */
  educated: number;
}

export function cityStats(c: CityState, _m?: RegionMask | null): CityStats {
  let housing = (BUILDINGS.townhall.housing ?? 0) * c.th;
  let care = 0;
  let joy = 0;
  let edu = 0;
  const cap: Stock = { coins: TOWNHALL.coinCap[c.th - 1] ?? 0, wood: TOWNHALL.matCap[c.th - 1] ?? 0, stone: TOWNHALL.matCap[c.th - 1] ?? 0 };
  const raw: Stock = { coins: 0, wood: 0, stone: 0 };
  for (const b of c.buildings) {
    const l = b.lvl;
    if (l < 1 || b.t === 'townhall') continue;
    const d = BUILDINGS[b.t];
    if (!d) continue;
    const k = LEVEL_OUT[l - 1];
    housing += (d.housing ?? 0) * k;
    care += (d.care ?? 0) * k;
    edu += (d.edu ?? 0) * k;
    joy += d.joy ?? 0;
    for (const r of RESOURCES) {
      raw[r] += (d.out?.[r] ?? 0) * k;
      cap[r] += (d.cap?.[r] ?? 0) * CAP_LEVEL[l - 1];
    }
  }
  const pop = Math.max(1, c.pop);
  const careScore = Math.min(20, (care / pop) * 20);
  const joyScore = Math.min(20, (joy * 100) / Math.max(100, pop));
  const bigWithoutCare = c.pop > 300 && care < c.pop * 0.5 ? 15 : 0;
  const happiness = Math.max(0, Math.min(100, 60 + careScore + joyScore - bigWithoutCare));
  const hf = 0.5 + happiness / 100;
  const educated = Math.min(1, edu / pop);
  const townhall = TOWNHALL.incomePerLevel * c.th;
  const taxes = c.pop * ECONOMY.taxPerCitizen * hf * (1 + ECONOMY.educationBonus * educated);
  const mines = raw.coins;
  const net = townhall + taxes + mines;
  const prod: Stock = { coins: net, wood: raw.wood, stone: raw.stone };
  return { housing, care, joy, edu, cap, prod, happiness, educated, income: { townhall, taxes, mines, net } };
}

/** Finish everything that completed by `t`. */
function completeUntil(c: CityState, t: number, m: RegionMask | null): void {
  for (const b of c.buildings)
    if (b.until && b.until <= t) {
      b.lvl++;
      b.until = 0;
      // the new homes fill at once: families were waiting for them
      const home = BUILDINGS[b.t]?.housing;
      if (home) c.pop += home * (LEVEL_OUT[b.lvl - 1] - (b.lvl > 1 ? LEVEL_OUT[b.lvl - 2] : 0));
    }
  if (c.thUntil && c.thUntil <= t) {
    c.th++;
    c.thUntil = 0;
    const hall = c.buildings.find((b) => b.t === 'townhall');
    if (hall) hall.lvl = c.th;
  }
  if (c.cutting?.length && m) {
    const done = c.cutting.filter((j) => j.until <= t);
    if (done.length) {
      const cut = cutBits(c, m);
      for (const j of done) {
        setBit(cut, j.i);
        const r = cutReward(m, j.i);
        c.res.wood += r.wood;
        c.crystals += r.crystals;
      }
      c.cut = toB64(cut);
      c.cutting = c.cutting.filter((j) => j.until > t);
    }
  }
}
function nextCompletion(c: CityState, after: number): number {
  let t = Infinity;
  for (const b of c.buildings) if (b.until > after && b.until < t) t = b.until;
  if (c.thUntil > after && c.thUntil < t) t = c.thUntil;
  for (const j of c.cutting ?? []) if (j.until > after && j.until < t) t = j.until;
  return t;
}

/**
 * Simulate the economy from c.tick to `now`. Production is capped at
 * ECONOMY.offlineCapHours; constructions complete on time regardless.
 * Production stops at the storage cap (purchases and refunds may exceed it).
 * The village never dies: the population never drops below the start.
 */
export function advance(c: CityState, now: number, m: RegionMask | null): void {
  if (now <= c.tick) return;
  const cap = ECONOMY.offlineCapHours * HOUR;
  let t = c.tick;
  if (now - t > cap) {
    // only the last `cap` hours produce; complete what finished before that
    completeUntil(c, now - cap, m);
    t = now - cap;
  }
  while (t < now) {
    completeUntil(c, t, m);
    const step = Math.min(now, t + HOUR, nextCompletion(c, t));
    const h = (step - t) / HOUR;
    const s = cityStats(c, m);
    for (const r of RESOURCES) {
      const add = s.prod[r] * h;
      if (add > 0 && c.res[r] < s.cap[r]) c.res[r] = Math.min(s.cap[r], c.res[r] + add);
    }
    // population grows into free housing while people are content
    const free = s.housing - c.pop;
    if (free > 0 && s.happiness >= 40) c.pop = Math.min(s.housing, c.pop + Math.max(h, free * ECONOMY.growthPerHour * h));
    else if (free < 0) c.pop = Math.max(START.pop, s.housing);
    t = step;
  }
  completeUntil(c, now, m);
  c.tick = now;
  const d = dayNumber(now);
  if (d !== c.day) {
    c.day = d;
    c.soldToday = {};
    c.crystalCellsToday = 0;
  }
}

// ---------------------------------------------------------------- placement

export function occupancy(c: CityState, m: RegionMask, ignoreId = -1): Uint8Array {
  const occ = newBits(m.w * m.h);
  for (const b of c.buildings) {
    if (b.id === ignoreId) continue;
    const s = BUILDINGS[b.t]?.size ?? 1;
    for (let y = b.y; y < b.y + s; y++)
      for (let x = b.x; x < b.x + s; x++) {
        const i = cellIndex(m, x, y);
        if (i >= 0) setBit(occ, i);
      }
  }
  return occ;
}

export function placementError(
  c: CityState,
  m: RegionMask,
  t: BuildingType,
  x: number,
  y: number,
  owned?: Uint8Array,
  occ?: Uint8Array,
  cut?: Uint8Array,
): string | null {
  const s = BUILDINGS[t].size;
  const own = owned ?? ownedBits(c, m);
  const busy = occ ?? occupancy(c, m);
  const felled = cut ?? cutBits(c, m);
  let trees = false;
  for (let yy = y; yy < y + s; yy++)
    for (let xx = x; xx < x + s; xx++) {
      const i = cellIndex(m, xx, yy);
      if (i < 0 || !getBit(own, i)) return 'not_owned';
      if (getBit(busy, i)) return 'occupied';
      if (treeAt(m, felled, i)) trees = true;
    }
  return trees ? 'trees' : null;
}

// ---------------------------------------------------------------- actions

export const ERRORS: Record<string, string> = {
  unknown: 'Неизвестное действие',
  locked: 'Нужна ратуша выше',
  no_builder: 'Все строители заняты',
  no_money: 'Не хватает ресурсов',
  no_room: 'Не помещается в хранилище: улучшите казну или склад',
  no_crystals: 'Не хватает кристаллов',
  not_owned: 'Эта земля вам не принадлежит',
  occupied: 'Место занято',
  not_found: 'Здание не найдено',
  max_level: 'Максимальный уровень',
  busy: 'Здание уже строится',
  requirements: 'Не выполнены условия',
  bad_cells: 'Эти клетки нельзя купить',
  not_adjacent: 'Земля должна примыкать к вашей',
  daily_limit: 'Дневной лимит',
  bad_name: 'Название: от 2 до 24 символов',
  already: 'Уже куплено',
  too_many: 'Слишком много за раз',
  too_many_buildings: 'Больше таких зданий сейчас нельзя: нужна ратуша выше',
  trees: 'Мешают деревья: сначала срубите их',
  no_tree: 'Здесь нет дерева',
  not_busy: 'Здесь ничего не строится',
};

export function applyAction(c: CityState, a: Action, m: RegionMask, now: number): ActionResult {
  advance(c, now, m);
  const fail = (error: string): ActionResult => ({ ok: false, error });
  switch (a.type) {
    case 'build': {
      const d = BUILDINGS[a.t];
      if (!d || a.t === 'townhall') return fail('unknown');
      if (!Number.isInteger(a.x) || !Number.isInteger(a.y)) return fail('unknown');
      const block = buildBlock(c, a.t, now);
      if (block && block !== 'no_money' && block !== 'no_crystals') return fail(block);
      const err = placementError(c, m, a.t, a.x, a.y);
      if (err) return fail(err);
      if (block) return fail(block);
      c.crystals -= crystalPrice(c, a.t);
      pay(c, buildingCost(a.t, 1));
      if (isInstant(a.t)) c.buildings.push({ id: c.nextId++, t: a.t, x: a.x, y: a.y, lvl: 1, until: 0 });
      else c.buildings.push({ id: c.nextId++, t: a.t, x: a.x, y: a.y, lvl: 0, until: now + buildHours(a.t, 1) * HOUR });
      break;
    }
    case 'upgrade': {
      const b = c.buildings.find((x) => x.id === a.id);
      if (!b || b.t === 'townhall') return fail('not_found');
      if (b.until) return fail('busy');
      const d = BUILDINGS[b.t];
      if (b.lvl >= d.maxLevel) return fail('max_level');
      if (b.lvl >= maxLevelAt(b.t, c.th)) return fail('locked');
      if (busyBuilders(c, now) >= builderCount(c)) return fail('no_builder');
      const cost = buildingCost(b.t, b.lvl + 1);
      if (!canAfford(c, cost)) return fail('no_money');
      pay(c, cost);
      b.until = now + buildHours(b.t, b.lvl + 1) * HOUR;
      break;
    }
    case 'move': {
      const b = c.buildings.find((x) => x.id === a.id);
      if (!b) return fail('not_found');
      if (b.until) return fail('busy');
      if (!Number.isInteger(a.x) || !Number.isInteger(a.y)) return fail('unknown');
      const err = placementError(c, m, b.t, a.x, a.y, undefined, occupancy(c, m, b.id));
      if (err) return fail(err);
      b.x = a.x;
      b.y = a.y;
      break;
    }
    case 'cut': {
      const i = a.i;
      if (!Number.isInteger(i) || i < 0 || i >= m.w * m.h) return fail('no_tree');
      if (!getBit(ownedBits(c, m), i)) return fail('not_owned');
      if (!treeAt(m, cutBits(c, m), i)) return fail('no_tree');
      if ((c.cutting ?? []).some((j) => j.i === i)) return fail('busy');
      if (busyBuilders(c, now) >= builderCount(c)) return fail('no_builder');
      const cost = cutCost(c);
      if (!canAfford(c, cost)) return fail('no_money');
      pay(c, cost);
      c.cutting = [...(c.cutting ?? []), { i, until: now + CUT.seconds * 1000 }];
      break;
    }
    case 'finish': {
      let left = 0;
      if (a.id === 0) left = c.thUntil - now;
      else {
        const b = c.buildings.find((x) => x.id === a.id);
        if (!b) return fail('not_found');
        left = b.until - now;
      }
      if (left <= 0) return fail('not_busy');
      const price = finishCost(left);
      if (c.crystals < price) return fail('no_crystals');
      c.crystals -= price;
      if (a.id === 0) c.thUntil = now;
      else c.buildings.find((x) => x.id === a.id)!.until = now;
      completeUntil(c, now, m);
      break;
    }
    case 'demolish': {
      const idx = c.buildings.findIndex((x) => x.id === a.id);
      if (idx < 0 || c.buildings[idx].t === 'townhall' || c.buildings[idx].t === 'builder') return fail('not_found');
      const b = c.buildings[idx];
      // a fifth of the last level comes back
      const back = buildingCost(b.t, Math.max(1, b.lvl));
      for (const r of RESOURCES) c.res[r] += Math.floor((back[r] ?? 0) * 0.2);
      c.buildings.splice(idx, 1);
      break;
    }
    case 'townhall': {
      if (c.th >= TOWNHALL.maxLevel) return fail('max_level');
      if (c.thUntil) return fail('busy');
      if (!townhallRequirements(c, m).every((r) => r.ok)) return fail('requirements');
      if (busyBuilders(c, now) >= builderCount(c)) return fail('no_builder');
      const cost = townhallCost(c.th);
      if (!canAfford(c, cost)) return fail('no_money');
      pay(c, cost);
      c.thUntil = now + TOWNHALL.hours[c.th - 1] * HOUR;
      break;
    }
    case 'land': {
      const err = buyLand(c, m, a.cells, a.pay);
      if (err) return fail(err);
      break;
    }
    case 'rename': {
      const n = cleanName(a.name);
      if (!n) return fail('bad_name');
      c.name = n;
      break;
    }
    default:
      return fail('unknown');
  }
  c.actions++;
  return { ok: true };
}

/** Buy region cells. They must be buildable, free, and connected to the city. */
function buyLand(c: CityState, m: RegionMask, cells: number[], payWith: 'coins' | 'crystals'): string | null {
  if (!Array.isArray(cells) || cells.length === 0) return 'bad_cells';
  if (cells.length > 400) return 'too_many';
  const owned = ownedBits(c, m);
  const want = new Set<number>();
  for (const i of cells) {
    if (!Number.isInteger(i) || i < 0 || i >= m.w * m.h) return 'bad_cells';
    if (!getBit(m.build, i) || getBit(owned, i)) return 'bad_cells';
    want.add(i);
  }
  // connectivity: grow from cells that touch owned land
  const reached = new Set<number>();
  const queue: number[] = [];
  const touchesOwned = (i: number): boolean => {
    const x = i % m.w;
    const y = (i - x) / m.w;
    return (
      (x > 0 && getBit(owned, i - 1)) ||
      (x < m.w - 1 && getBit(owned, i + 1)) ||
      (y > 0 && getBit(owned, i - m.w)) ||
      (y < m.h - 1 && getBit(owned, i + m.w))
    );
  };
  for (const i of want) if (touchesOwned(i)) {
    reached.add(i);
    queue.push(i);
  }
  while (queue.length) {
    const i = queue.pop()!;
    const x = i % m.w;
    for (const j of [x > 0 ? i - 1 : -1, x < m.w - 1 ? i + 1 : -1, i - m.w, i + m.w])
      if (j >= 0 && want.has(j) && !reached.has(j)) {
        reached.add(j);
        queue.push(j);
      }
  }
  if (reached.size !== want.size) return 'not_adjacent';
  const n = want.size;
  if (payWith === 'crystals') {
    if (c.crystalCellsToday + n > LAND.crystalCellsPerDay) return 'daily_limit';
    const price = landCrystals(c.ownedCount, m.cells, n);
    if (c.crystals < price) return 'no_crystals';
    c.crystals -= price;
    c.crystalCellsToday += n;
  } else {
    const price = landCost(c.ownedCount, m.cells, n);
    if (c.res.coins < price) return 'no_money';
    c.res.coins -= price;
  }
  for (const i of want) setBit(owned, i);
  c.owned = toB64(owned);
  c.ownedCount += n;
  return null;
}

/** Apply a batch; failed actions are skipped and reported, the rest still apply. */
export function applyBatch(c: CityState, actions: Action[], m: RegionMask, now: number): ActionResult[] {
  return actions.map((a) => applyAction(c, a, m, now));
}

/** A coarse score for the leaderboard / map labels. */
export function cityLevelLabel(th: number): string {
  return (
    ['Хутор', 'Поселение', 'Деревня', 'Большая деревня', 'Село', 'Местечко', 'Городок', 'Город', 'Большой город', 'Столица края'][th - 1] ??
    'Хутор'
  );
}
