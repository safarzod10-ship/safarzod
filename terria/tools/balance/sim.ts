// TERRIA balance simulator: a bot plays one village with the REAL rules
// (src/game/rules.ts) from the starter plot to town hall 10 with every
// building at its maximum. Actions happen only during sessions.
//
//   node tools/balance/sim.ts [builders=1] [sessions=6] [--log]
//
// It prints the day each town hall level was reached, where the time went,
// and any cost that does not fit into the storage of its town hall level.
import { BUILDINGS, BUILD_ORDER, GOODS, MARKET, RESOURCES, TOWNHALL, type BuildingType, type Cost } from '../../src/game/config.ts';
import {
  advance,
  applyAction,
  buildBlock,
  buildingCost,
  busyBuilders,
  builderCount,
  canAfford,
  cityStats,
  countOf,
  freeSpot,
  landCost,
  maxCountAt,
  maxLevelAt,
  newCity,
  ownedBits,
  townhallCost,
  townhallRequirements,
  type RegionMask,
} from '../../src/game/rules.ts';
import { getBit } from '../../src/game/bits.ts';
import type { CityState } from '../../src/game/types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const BUILDERS = Number(args[0] ?? 1);
const SESSIONS = Number(args[1] ?? 6);
const LOG = process.argv.includes('--log');

// a square reference region (8464 cells), every cell buildable
const W = 92;
const mask: RegionMask = {
  id: 0,
  x0: 1000,
  y0: 1000,
  w: W,
  h: W,
  build: new Uint8Array(Math.ceil((W * W) / 8)).fill(255),
  wood: new Uint8Array(Math.ceil((W * W) / 8)),
  tree: new Uint8Array(Math.ceil((W * W) / 8)),
  cells: W * W,
  start: { x: 1000 + 41, y: 1000 + 41, w: 9, h: 9 },
  hall: { x: 1000 + 44, y: 1000 + 44 },
};

const c: CityState = newCity(0, 'Сим', mask, 0);

const thDay: number[] = [0];
let now = 0;
let marketCoins = 0;
let landCoins = 0;
const spent: Record<string, number> = {};
const overCapWarn = new Set<string>();

function act(a: Parameters<typeof applyAction>[1]): boolean {
  const r = applyAction(c, a, mask, now);
  if (LOG && r.ok) console.log(`${(now / DAY).toFixed(2)}d th${c.th}`, JSON.stringify(a).slice(0, 80));
  return r.ok;
}

const centre = { x: mask.hall.x + 1, y: mask.hall.y + 1 };
const ring: number[] = [];
for (let i = 0; i < W * W; i++) ring.push(i);
const dist = (i: number): number => {
  const x = (i % W) + mask.x0 - centre.x;
  const y = Math.floor(i / W) + mask.y0 - centre.y;
  return x * x + y * y;
};
ring.sort((a, b) => dist(a) - dist(b));

function buyLand(n: number): boolean {
  const owned = ownedBits(c, mask);
  const cells: number[] = [];
  for (const i of ring) {
    if (cells.length >= n) break;
    if (!getBit(owned, i)) cells.push(i);
  }
  if (!cells.length) return false;
  const price = landCost(c.ownedCount, mask.cells, cells.length);
  if (c.res.coins < price) return false;
  if (!act({ type: 'land', cells, pay: 'coins' })) {
    // fall back to one cell at a time (keeps the purchase connected)
    let ok = false;
    for (const i of cells) ok = act({ type: 'land', cells: [i], pay: 'coins' }) || ok;
    if (ok) landCoins += price;
    return ok;
  }
  landCoins += price;
  return true;
}

function spotFor(t: BuildingType): { x: number; y: number } | null {
  return freeSpot(c, mask, t, centre.x, centre.y);
}

/** Buy missing wood / stone on the system market when coins can cover it. */
function topUp(cost: Cost, reserveCoins = 0): boolean {
  let price = 0;
  const need: Partial<Record<(typeof GOODS)[number], number>> = {};
  for (const g of GOODS) {
    const d = (cost[g] ?? 0) - c.res[g];
    if (d > 0) {
      need[g] = Math.ceil(d);
      price += Math.ceil(d) * MARKET.base[g] * MARKET.systemSellMul;
    }
  }
  if (!price) return true;
  if (c.res.coins - price < (cost.coins ?? 0) + reserveCoins) return false;
  const cap = cityStats(c, mask).cap;
  for (const g of GOODS) if ((cost[g] ?? 0) > cap[g]) return false;
  for (const g of GOODS) if (need[g]) c.res[g] += need[g]!;
  c.res.coins -= price;
  marketCoins += price;
  return true;
}

const total = (k: Cost): number => (k.coins ?? 0) + (k.wood ?? 0) + (k.stone ?? 0);

function freeBuilder(): boolean {
  return busyBuilders(c, now) < builderCount(c);
}

/** One session: do everything affordable, most useful first. */
function session(): void {
  sessionStart = now;
  for (let guard = 0; guard < 200; guard++) {
    let did = false;
    // 1. town hall
    if (c.th < TOWNHALL.maxLevel && !c.thUntil && freeBuilder()) {
      const reqs = townhallRequirements(c, mask);
      const land = reqs[1];
      if (!land.ok) {
        const want = Math.ceil(TOWNHALL.land[c.th - 1] * mask.cells) - c.ownedCount;
        const price = landCost(c.ownedCount, mask.cells, want);
        if (c.res.coins >= price) did = buyLand(want) || did;
        else if (c.res.coins > price * 0.3) did = buyLand(Math.max(4, Math.floor(want * 0.3))) || did;
      }
      if (townhallRequirements(c, mask).every((r) => r.ok)) {
        const cost = townhallCost(c.th);
        if (!canAfford(c, cost)) topUp(cost);
        if (act({ type: 'townhall' })) {
          spent.townhall = (spent.townhall ?? 0) + total(cost);
          did = true;
        }
      }
    }
    // 2. new buildings
    for (const t of BUILD_ORDER) {
      if (t === 'builder' || BUILDINGS[t].crystals) continue;
      if (BUILDINGS[t].category === 'decor') continue;
      if (countOf(c, t) >= maxCountAt(t, c.th) || maxLevelAt(t, c.th) < 1) continue;
      if (!freeBuilder()) break;
      const cost = buildingCost(t, 1);
      if (!canAfford(c, cost)) topUp(cost);
      if (buildBlock(c, t, now)) continue;
      let p = spotFor(t);
      if (!p) {
        buyLand(BUILDINGS[t].size * BUILDINGS[t].size * 3);
        p = spotFor(t);
      }
      if (p && act({ type: 'build', t, ...p })) {
        spent[t] = (spent[t] ?? 0) + total(cost);
        did = true;
      }
    }
    // 3. upgrades: the cheapest useful one first
    if (freeBuilder()) {
      const s = cityStats(c, mask);
      const thNeedsPop = c.th < 10 && c.pop < TOWNHALL.pop[c.th - 1];
      const next = c.th < 10 ? townhallCost(c.th) : {};
      const storageShort = RESOURCES.some((r) => (next[r] ?? 0) > s.cap[r]);
      const cands = c.buildings
        .filter((b) => b.t !== 'townhall' && !b.until && b.lvl >= 1 && b.lvl < maxLevelAt(b.t, c.th) && b.lvl < BUILDINGS[b.t].maxLevel)
        .map((b) => {
          const cost = buildingCost(b.t, b.lvl + 1);
          let w = total(cost);
          const cat = BUILDINGS[b.t].category;
          if (cat === 'production') w *= 0.5;
          if (cat === 'storage' && storageShort) w *= 0.3;
          if (b.t === 'house' && thNeedsPop) w *= 0.5;
          return { b, cost, w };
        })
        .sort((a, b) => a.w - b.w);
      for (const k of cands) {
        if (!canAfford(c, k.cost)) topUp(k.cost);
        if (act({ type: 'upgrade', id: k.b.id })) {
          spent[k.b.t] = (spent[k.b.t] ?? 0) + total(k.cost);
          did = true;
          break;
        }
        // save up for the town hall rather than draining everything into small upgrades
        break;
      }
    }
    // 4. a little decor while happiness is not maxed
    const s = cityStats(c, mask);
    const joyScore = Math.min(20, (s.joy * 100) / Math.max(100, c.pop));
    if (joyScore < 18) {
      for (const t of ['gazebo', 'square', 'bench', 'flowerbed', 'lamp'] as BuildingType[]) {
        const cost = buildingCost(t, 1);
        if (c.res.coins < (cost.coins ?? 0) * 6) continue;
        if (buildBlock(c, t, now)) continue;
        let p = spotFor(t);
        if (!p) {
          buyLand(8);
          p = spotFor(t);
        }
        if (p && act({ type: 'build', t, ...p })) {
          spent.decor = (spent.decor ?? 0) + total(cost);
          did = true;
          break;
        }
      }
    }
    if (!did) {
      // short timers finish while the player is still in the game (up to 10 minutes a session)
      const next = Math.min(c.thUntil || Infinity, ...c.buildings.map((x) => x.until || Infinity));
      if (next - now <= 10 * 60_000 && next - sessionStart <= 10 * 60_000) {
        now = next;
        advance(c, now, mask);
        continue;
      }
      break;
    }
  }
}
let sessionStart = 0;

function done(): boolean {
  if (c.th < 10 || c.thUntil) return false;
  for (const t of BUILD_ORDER) {
    if (BUILDINGS[t].category === 'decor' || t === 'builder') continue;
    if (countOf(c, t) < maxCountAt(t, 10)) return false;
  }
  return c.buildings.every((b) => b.t === 'townhall' || b.until === 0 && b.lvl >= Math.min(BUILDINGS[b.t].maxLevel, maxLevelAt(b.t, 10)));
}

// extra builders bought with crystals (the sim gives the crystals)
for (let i = 1; i < BUILDERS; i++) {
  c.crystals += [0, 250, 500, 1000, 2000][i];
  act({ type: 'build', t: 'builder', ...(spotFor('builder') ?? { x: 0, y: 0 }) });
}

// sessions spread over the waking day (8:00 .. 23:00)
const hours = Array.from({ length: SESSIONS }, (_, i) => 8 + (15 * i) / Math.max(1, SESSIONS - 1));
let idleBuilderHours = 0;
let day = 0;
for (; day < 400 && !done(); day++) {
  for (const hh of hours) {
    const t = day * DAY + hh * HOUR;
    // builder idle time between sessions
    const free = builderCount(c) - busyBuilders(c, now);
    idleBuilderHours += (free * (t - now)) / HOUR;
    now = t;
    const th0 = c.th;
    advance(c, now, mask);
    session();
    for (let l = th0 + 1; l <= c.th; l++) thDay[l - 1] = now / DAY;
  }
  // storage check: every cost unlocked at this town hall must fit
  const s = cityStats(c, mask);
  const maxCap = (t: BuildingType, lvl: number) => buildingCost(t, lvl);
  for (const t of BUILD_ORDER) {
    const lvl = maxLevelAt(t, c.th);
    if (lvl < 1) continue;
    const cost = maxCap(t, lvl);
    for (const r of RESOURCES)
      if ((cost[r] ?? 0) > s.cap[r] && !overCapWarn.has(`${t}${lvl}${r}`)) {
        overCapWarn.add(`${t}${lvl}${r}`);
        if (LOG) console.log(`  (day ${day}) ${t} L${lvl} needs ${r} ${cost[r]} > cap ${Math.round(s.cap[r])} at th${c.th}`);
      }
  }
}
const s = cityStats(c, mask);
console.log(`builders ${BUILDERS}, ${SESSIONS} sessions/day`);
console.log('town hall reached on day:', thDay.map((d, i) => `${i + 1}:${d.toFixed(1)}`).join('  '));
console.log(`everything maxed: ${done() ? `day ${day}` : `NOT DONE after ${day} days`}`);
console.log(`final: pop ${Math.round(c.pop)}, happiness ${s.happiness.toFixed(0)}, coins/h ${s.prod.coins.toFixed(0)} (taxes ${s.income.taxes.toFixed(0)}, mines ${s.income.mines.toFixed(0)}), wood/h ${s.prod.wood.toFixed(0)}, stone/h ${s.prod.stone.toFixed(0)}`);
console.log(`land: ${((c.ownedCount / mask.cells) * 100).toFixed(1)} % for ${Math.round(landCoins)} coins; market purchases ${Math.round(marketCoins)} coins`);
console.log(`builder idle: ${((idleBuilderHours / (day * 24 * builderCount(c))) * 100).toFixed(0)} %`);
console.log('spent:', Object.entries(spent).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${Math.round(v / 1000)}k`).join(', '));
const counts: Record<string, string> = {};
for (const b of c.buildings) counts[b.t] = (counts[b.t] ? counts[b.t] + ',' : '') + b.lvl;
console.log('buildings:', Object.entries(counts).map(([k, v]) => `${k}[${v}]`).join(' '));
if (overCapWarn.size) console.log('over storage at some point:', [...overCapWarn].join(' '));
