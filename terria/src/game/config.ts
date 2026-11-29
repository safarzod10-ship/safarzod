/**
 * TERRIA balance. The numbers were tuned with the balance simulator
 * (tools/balance/sim.ts runs the real rules below): a diligent player with the
 * one free builder (6 short sessions a day) reaches town hall 10 and upgrades
 * everything to the maximum in about 90 days.
 *
 * Shared by the client (prediction, UI) and the server (authority). Pure data:
 * no DOM, no PixiJS, no Workers APIs.
 *
 * The roster and the levels by town hall follow docs/BUILDINGS.md.
 */

export const RESOURCES = ['coins', 'wood', 'stone'] as const;
export type Res = (typeof RESOURCES)[number];
/** Resources that can be traded on the market. */
export const GOODS = ['wood', 'stone'] as const;
export type Good = (typeof GOODS)[number];

export const RES_LABEL: Record<Res, string> = {
  coins: 'Монеты',
  wood: 'Дерево',
  stone: 'Камень',
};
export const RES_ICON: Record<Res, string> = { coins: '🪙', wood: '🪵', stone: '🪨' };

/** Region size the balance was tuned for (median buildable 16 m cells per region). */
export const REFERENCE_REGION_CELLS = 8500;
/** A grid cell is 16 x 16 m (GRID_CELL in core/config.ts). */
export const CELL_M = 16;

export const START = {
  res: { coins: 1000, wood: 400, stone: 300 } as Record<Res, number>,
  pop: 10,
  crystals: 0,
};

export type BuildingType =
  | 'townhall'
  | 'builder'
  | 'house'
  | 'farm'
  | 'mine'
  | 'warehouse'
  | 'treasury'
  | 'hospital'
  | 'school'
  | 'post'
  | 'square'
  | 'fountain'
  | 'monument'
  | 'gazebo'
  | 'flowerbed'
  | 'bench'
  | 'lamp';

export type Cost = Partial<Record<Res, number>>;

export interface BuildingDef {
  name: string;
  /** Footprint side in cells (square). */
  size: number;
  /** Cost of level 1; level n costs `cost * LEVEL_COST[n-1]`. */
  cost: Cost;
  /** Crystal price instead of a resource cost (some decorations). */
  crystals?: number;
  /** Citizens housed at level 1 (scaled by LEVEL_OUT). */
  housing?: number;
  /** Production per hour at level 1 (scaled by LEVEL_OUT). */
  out?: Cost;
  /** Storage at level 1 (scaled by CAP_LEVEL). */
  cap?: Cost;
  /** Citizens covered by healthcare at level 1. */
  care?: number;
  /** Pupils taught at level 1: educated citizens pay more tax. */
  edu?: number;
  /** Player-exchange orders the city may keep open, at level 1 (post). */
  orders?: number;
  /** Happiness points (decorations). */
  joy?: number;
  /** Max level of the type at all (decorations and huts stay at 1). */
  maxLevel: number;
  /** Max level by town hall level (index th-1); 0 = still locked. */
  lvl: number[];
  /** How many may stand by town hall level (index th-1). */
  count: number[];
  category: 'core' | 'living' | 'production' | 'storage' | 'service' | 'decor';
  description: string;
}

const ALL = (n: number): number[] => Array(10).fill(n);
const FROM = (th: number, n: number): number[] => Array.from({ length: 10 }, (_, i) => (i + 1 >= th ? n : 0));

export const BUILDINGS: Record<BuildingType, BuildingDef> = {
  townhall: {
    name: 'Ратуша', size: 3, cost: {}, housing: 10, maxLevel: 10, lvl: ALL(10), count: ALL(1), category: 'core',
    description: 'Сердце деревни. Её уровень открывает новые здания и следующие уровни построек.',
  },
  builder: {
    name: 'Хижина строителя', size: 1, cost: {}, maxLevel: 1, lvl: ALL(1), count: ALL(5), category: 'core',
    description: 'Здесь живёт строитель: одна хижина — одна стройка одновременно. Первая бесплатно.',
  },
  house: {
    name: 'Жилой дом', size: 2, cost: { coins: 50, wood: 30, stone: 20 }, housing: 10, maxLevel: 10,
    lvl: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], count: [2, 3, 4, 5, 6, 7, 8, 9, 10, 12], category: 'living',
    description: 'Здесь живут жители. Они платят налоги монетами.',
  },
  farm: {
    name: 'Ферма', size: 4, cost: { coins: 70 }, out: { wood: 21, stone: 16 }, maxLevel: 8,
    lvl: [1, 2, 3, 4, 5, 6, 7, 8, 8, 8], count: [1, 1, 1, 2, 2, 2, 3, 3, 3, 3], category: 'production',
    description: 'Хозяйство деревни. Даёт дерево и камень для стройки; они лежат на складе.',
  },
  mine: {
    name: 'Шахта', size: 3, cost: { coins: 10, wood: 45, stone: 35 }, out: { coins: 24 }, maxLevel: 10,
    lvl: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], count: [1, 1, 2, 2, 2, 3, 3, 3, 4, 4], category: 'production',
    description: 'Вагонетки везут золото из штолен. Монеты складываются в казну.',
  },
  warehouse: {
    name: 'Склад', size: 3, cost: { coins: 110 }, cap: { wood: 700, stone: 700 }, maxLevel: 8,
    lvl: [1, 2, 3, 4, 5, 6, 6, 7, 8, 8], count: [1, 1, 1, 2, 2, 2, 2, 3, 3, 3], category: 'storage',
    description: 'Хранит дерево и камень. Когда склад полон, ферма ждёт.',
  },
  treasury: {
    name: 'Казна', size: 2, cost: { wood: 90, stone: 70 }, cap: { coins: 4000 }, maxLevel: 8,
    lvl: [0, 1, 2, 3, 4, 5, 6, 7, 8, 8], count: [0, 1, 1, 1, 1, 2, 2, 2, 2, 2], category: 'storage',
    description: 'Хранит монеты. Когда казна полна, шахта и налоги ждут.',
  },
  hospital: {
    name: 'Больница', size: 3, cost: { coins: 900, wood: 450, stone: 450 }, care: 160, maxLevel: 6,
    lvl: [0, 0, 1, 2, 3, 4, 4, 5, 5, 6], count: [0, 0, 1, 1, 1, 1, 2, 2, 2, 2], category: 'service',
    description: 'Лечит жителей. Без больниц большая деревня грустнеет.',
  },
  school: {
    name: 'Школа', size: 3, cost: { coins: 800, wood: 450, stone: 350 }, edu: 150, maxLevel: 6,
    lvl: [0, 0, 1, 2, 3, 4, 4, 5, 5, 6], count: [0, 0, 1, 1, 1, 1, 2, 2, 2, 2], category: 'service',
    description: 'Учит детей. Образованные жители платят до 25 % больше налогов.',
  },
  post: {
    name: 'Почта', size: 2, cost: { coins: 250, wood: 150, stone: 120 }, orders: 2, maxLevel: 5,
    lvl: [0, 1, 1, 2, 2, 3, 3, 4, 4, 5], count: [0, 1, 1, 1, 1, 1, 1, 1, 1, 1], category: 'service',
    description: 'Письма и предложения от других игроков: открывает биржу, с уровнем — больше заявок.',
  },
  square: {
    name: 'Сквер', size: 2, cost: { coins: 150 }, joy: 6, maxLevel: 1, lvl: ALL(1), count: ALL(8), category: 'decor',
    description: 'Брусчатка, клумбы и скамейки. Радует жителей.',
  },
  fountain: {
    name: 'Фонтан', size: 2, cost: {}, crystals: 60, joy: 25, maxLevel: 1, lvl: FROM(3, 1), count: FROM(3, 2), category: 'decor',
    description: 'Украшение за кристаллы. Заметно радует жителей.',
  },
  monument: {
    name: 'Памятник основателю', size: 2, cost: {}, crystals: 150, joy: 60, maxLevel: 1, lvl: FROM(5, 1), count: FROM(5, 1),
    category: 'decor', description: 'Украшение за кристаллы в честь основателя деревни.',
  },
  gazebo: {
    name: 'Беседка', size: 2, cost: { coins: 1500, wood: 400 }, joy: 12, maxLevel: 1, lvl: FROM(4, 1), count: FROM(4, 4),
    category: 'decor', description: 'Место для вечерних разговоров. Радует жителей.',
  },
  flowerbed: {
    name: 'Клумба', size: 1, cost: { coins: 40 }, joy: 2, maxLevel: 1, lvl: ALL(1), count: ALL(20), category: 'decor',
    description: 'Цветы у дорожки.',
  },
  bench: {
    name: 'Скамейка', size: 1, cost: { coins: 35 }, joy: 2, maxLevel: 1, lvl: ALL(1), count: ALL(20), category: 'decor',
    description: 'Посидеть и посмотреть на деревню.',
  },
  lamp: {
    name: 'Фонарь', size: 1, cost: { coins: 30 }, joy: 1, maxLevel: 1, lvl: ALL(1), count: ALL(30), category: 'decor',
    description: 'Свет по вечерам.',
  },
};

/** Building types in the order of the build menu. */
export const BUILD_ORDER: BuildingType[] = [
  'house', 'farm', 'mine', 'warehouse', 'treasury', 'hospital', 'school', 'post', 'builder',
  'square', 'flowerbed', 'bench', 'lamp', 'fountain', 'gazebo', 'monument',
];

/** Cost to reach level n, relative to the level-1 cost. */
export const LEVEL_COST = [1, 2.2, 4.5, 9, 17, 32, 60, 110, 200, 360];
/** Output / housing / storage / care multiplier at level n. */
export const LEVEL_OUT = [1, 1.5, 2.2, 3.1, 4.3, 5.8, 7.6, 9.8, 12.5, 15.8];
/** Storage multiplier at level n (treasury, warehouse): grows fast so storages gate the town hall. */
export const CAP_LEVEL = [1, 2, 4, 8, 14, 22, 34, 52, 78, 110];
/** Build time of level n in hours for a 3x3 building (scaled by sqrt(area / 9)). */
export const LEVEL_HOURS = [0.005, 0.15, 0.6, 1.6, 3.3, 5.5, 8.8, 12, 17, 23];
/** Decorations and huts are placed almost at once. */
export const DECOR_HOURS = 0.005;

/** Trees on owned land are obstacles: a builder cuts one at a time. */
export const CUT = {
  /** coins per town hall level */
  coinsPerTh: 15,
  seconds: 8,
  /** wood a cut tree gives: base + up to `woodSpread` more */
  wood: 18,
  woodSpread: 22,
  /** one tree in `crystalEvery` hides 1..3 crystals */
  crystalEvery: 6,
};

/** Finishing a construction at once costs crystals: ceil(minutes ^ exp * k), at least 1. */
export const FINISH = { exp: 0.78, k: 0.85 };

/** Crystal price of the n-th builder hut (the first is free). */
export const BUILDER_HUTS = [0, 250, 500, 1000, 2000];

export const TOWNHALL = {
  maxLevel: 10,
  /** coins to go from level n to n+1 (index n-1); wood and stone are TOWNHALL.materials of it each */
  cost: [300, 1500, 5000, 14000, 32000, 65000, 120000, 200000, 320000],
  /** population needed to start the upgrade from level n, for a reference-size region */
  pop: [20, 55, 100, 170, 260, 380, 540, 760, 1050],
  /** share of the region that must be owned to start the upgrade from level n */
  land: [0.008, 0.02, 0.04, 0.06, 0.09, 0.13, 0.18, 0.25, 0.33],
  /** hours of construction from level n */
  hours: [0.05, 0.6, 2.5, 5, 10, 16, 24, 32, 46],
  /** base funding, coins per hour per level */
  incomePerLevel: 10,
  materials: 0.25,
  /** storage the town hall itself gives at level n (treasuries and warehouses add the rest) */
  coinCap: [1000, 1500, 2000, 3000, 5000, 8000, 12000, 16000, 20000, 25000],
  matCap: [600, 800, 1200, 2000, 3000, 4000, 6000, 8000, 10000, 12000],
};

export const ECONOMY = {
  /** coins per citizen per hour */
  taxPerCitizen: 0.36,
  /** tax bonus when every citizen is covered by schools */
  educationBonus: 0.25,
  /** offline production is capped (the village never decays, it just waits) */
  offlineCapHours: 12,
  growthPerHour: 0.5,
};

export const LAND = {
  /** price(f) = base * (1 + k * f^g), f = owned share of the region */
  base: 5.57,
  k: 52.33,
  g: 1.885,
  /** 1 crystal buys land worth this many coins */
  crystalRate: 25,
  /** crystal land purchases per day (cells) */
  crystalCellsPerDay: 100,
  /** the starter plot is 1 % of the region */
  starterShare: 0.01,
};

export const MARKET = {
  /** Reference prices in coins per unit. The live price drifts with player trades. */
  base: { wood: 1, stone: 1.2 } as Record<Good, number>,
  /** The system sells to players at ref * sellMul and buys from them at ref * buyMul. */
  systemSellMul: 1.25,
  systemBuyMul: 0.75,
  /** Units per resource a city may sell to the system per day, per town hall level. */
  systemBuyQuotaPerTh: 400,
  /** Drift bounds of the reference price. */
  minMul: 0.4,
  maxMul: 2.5,
  /** Weight of one trade in the reference price (scaled by volume, capped). */
  tradeWeightPer1000: 0.05,
  tradeWeightMax: 0.2,
  /** Exchange fee taken from the seller's coins. */
  fee: 0.02,
  orderTtlHours: 72,
  maxOrderQty: 1_000_000,
};

/** Inactive cities: after this many days without a visit the city is marked abandoned. */
export const INACTIVITY = {
  /** never did anything after creating the city */
  untouchedDays: 3,
  /** town hall 1-2, 3-4, 5+ */
  daysByTh: [7, 7, 21, 21, 45, 45, 45, 45, 45, 45],
  /** warn through the bot this many days before */
  warnDaysBefore: 2,
};

export interface CrystalPack {
  id: string;
  stars: number;
  crystals: number;
  label: string;
}
export const CRYSTAL_PACKS: CrystalPack[] = [
  { id: 'p25', stars: 25, crystals: 150, label: 'Горсть' },
  { id: 'p50', stars: 50, crystals: 320, label: 'Мешочек' },
  { id: 'p100', stars: 100, crystals: 700, label: 'Сундук' },
  { id: 'p250', stars: 250, crystals: 1900, label: 'Ларец' },
  { id: 'p500', stars: 500, crystals: 4000, label: 'Казна' },
];

export const NAME = { min: 2, max: 24 };
