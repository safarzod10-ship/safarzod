/**
 * The game on top of the map: wires the store (server state + prediction),
 * the city layers on the map, the fog around the player's land, the editing
 * modes (placing a building, buying land), the tutorial and the UI shell.
 */
import type { CameraView } from '../camera/CameraController.ts';
import { BUILDINGS, CELL_M, CUT, TOWNHALL, type BuildingType } from '../game/config.ts';
import { getBit, setBit } from '../game/bits.ts';
import {
  buildBlock,
  buildHours,
  buildingCost,
  builderCount,
  busyBuilders,
  canAfford,
  cityStats,
  cutBits,
  cutCost,
  cutReward,
  ERRORS,
  finishCost,
  freeSpot,
  maxLevelAt,
  treeAt,
  landCost,
  landCrystals,
  ownedBits,
  placementError,
  occupancy,
  type RegionMask,
} from '../game/rules.ts';
import type { CityState, MeResponse, WorldCitySummary } from '../game/types.ts';
import type { MapApp } from '../rendering/MapApp.ts';
import { ApiError, type Api } from './api.ts';
import { models } from './city/atlas.ts';
import { CityRenderer } from './city/CityRenderer.ts';
import { Clouds } from './clouds.ts';
import { LandFog } from './city/LandFog.ts';
import { OthersLayer, type RegionIndexEntry } from './city/OthersLayer.ts';
import { frontierPlots, Ghost, PlacementGrid, PlotsOverlay, type Plot } from './city/tools.ts';
import type { Game } from './context.ts';
import { btn, duration, h, int, num, plural } from './dom.ts';
import { costLine } from './ui/bits.ts';
import { RES_SVG, UI_SVG } from './icons.ts';
import { Store, errorText } from './store.ts';
import { haptic, openInvoice, tg, tgUserName, watchSafeArea } from './tg.ts';
import { buildScreen } from './ui/build.ts';
import { buildingScreen } from './ui/building.ts';
import { cityScreen } from './ui/city.ts';
import { marketScreen } from './ui/market.ts';
import { otherCityScreen, treasuryScreen } from './ui/misc.ts';
import { showOnboarding } from './ui/onboarding.ts';
import { profileScreen } from './ui/profile.ts';
import { Shell, type ActButton, type Tab } from './ui/shell.ts';
import { Tutorial } from './ui/tutorial.ts';
import './app.css';

export type Mode =
  | { kind: 'none' }
  | { kind: 'build'; t: BuildingType; cx: number; cy: number; pinned: boolean; moveId?: number }
  | { kind: 'expand'; picked: Plot | null; pay: 'coins' | 'crystals' };

/** The world beyond the player's region opens at this town hall level. */
export const WORLD_TH = 5;

export class TerriaGame implements Game {
  readonly store: Store;
  readonly shell: Shell;
  readonly map: MapApp;
  private readonly atlas = models;
  private city: CityRenderer | null = null;
  private readonly ghost: Ghost;
  private readonly grid: PlacementGrid;
  private readonly plotsView: PlotsOverlay;
  private readonly others: OthersLayer;
  private fog: LandFog | null = null;
  private mode: Mode = { kind: 'none' };
  private renderedLayout = -1;
  private lastOwned = -1;
  private secondTimer = 0;
  private worldTimer = 0;
  private perfToggle: () => void;
  private plots: Plot[] = [];
  private tags = new Map<number, HTMLButtonElement>();
  private confirmPin: HTMLElement | null = null;
  private okBtn: HTMLButtonElement | null = null;
  private worldBtn: HTMLButtonElement | null = null;
  private worldOpen: boolean | null = null;
  private drag: { dx: number; dy: number; moved: boolean } | null = null;
  /** a press on the selected building: becomes a move once the finger travels */
  private press: { id: number; x: number; y: number; dx: number; dy: number } | null = null;
  private selected: { kind: 'building'; id: number } | { kind: 'tree'; i: number } | null = null;
  private readonly timers = new Map<string, HTMLElement>();
  private hint: HTMLElement | null = null;
  readonly tutorial: Tutorial;

  constructor(map: MapApp, root: HTMLElement, api: Api, perfToggle: () => void) {
    this.map = map;
    this.perfToggle = perfToggle;
    this.store = new Store(api);
    this.shell = new Shell(root);
    const layers = map.scene.layers;
    // the fog sits over buildings and trees but under labels, the ghost and price tags
    this.fog = new LandFog(layers.overlay, map.scene.noise, () => this.map.wake());
    layers.overlay.setChildIndex(this.fog.mesh, Math.min(layers.overlay.children.length - 1, 1));
    this.grid = new PlacementGrid(layers.overlay);
    this.plotsView = new PlotsOverlay(layers.overlay);
    this.ghost = new Ghost(this.atlas, layers.overlay);
    this.others = new OthersLayer(api, this.atlas, layers);
    this.others.onClearingsChanged = () => this.updateClearings();
    this.atlas.onPage(() => {
      this.city?.refreshSprites();
      this.others.refreshSprites();
      this.map.wake();
    });
    this.shell.onTab = (t) => this.openTab(t);
    this.shell.onTreasury = () => this.shell.openSheet(treasuryScreen(this));
    this.shell.onProfile = () => this.openTab('profile');
    this.store.on(() => this.onStore());
    this.store.onError((m) => this.shell.toast(m, true));
    this.tutorial = new Tutorial(this);
    this.sideButtons();
    watchSafeArea();
  }

  get currentMode(): Mode {
    return this.mode;
  }

  /** Called once the loading screen has revealed the map. */
  async start(me: Promise<MeResponse>): Promise<void> {
    await this.atlas.ready.catch((e) => console.error('building models failed to load', e));
    void Clouds.create(this.map);
    this.shell.show();
    void this.loadWorld();
    let res: MeResponse;
    try {
      res = await me;
    } catch (err) {
      this.shell.toast(err instanceof ApiError ? errorText(err.code, err.message) : 'Нет связи с сервером', true);
      return;
    }
    this.store.user = res.user;
    if (!res.city) {
      this.shell.root.classList.add('no-city'); // nothing to show until the city exists
      this.map.camera.fitWorld();
      showOnboarding(
        this.shell.root,
        {
          found: async (name) => {
            try {
              const r = await this.store.api.createCity(name);
              if (!r.city) return r.full ? 'full' : 'error';
              await this.store.loadMask(r.city.regionId);
              this.store.setServer(r.city, r.serverTime);
              this.store.user = r.user;
              this.flyToCity(true);
              return 'ok';
            } catch (err) {
              if (err instanceof ApiError && err.code === 'full') return 'full';
              return 'error';
            }
          },
          done: () => {
            this.flyToCity(false, 1.1);
            this.tutorial.begin(true);
          },
        },
        tgUserName() ? `Деревня ${tgUserName()}` : '',
        res.freeRegions,
      );
      return;
    }
    await this.store.loadMask(res.city.regionId);
    this.store.setServer(res.city, res.serverTime);
    this.flyToCity(false);
    this.tutorial.begin(false);
  }

  // ------------------------------------------------------------------ frame
  private onStore(): void {
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return;
    if (!this.city) {
      this.city = new CityRenderer(this.atlas, this.map.scene.layers, m, true);
      this.map.addFrameListener((view, dt, t) => {
        if (this.fog?.update(t)) this.map.wake();
        const smoke = this.city?.smoke;
        if (!smoke?.active) return;
        // puffs are only worth drawing when the buildings are big enough to see
        const near = view.scale > 0.35;
        smoke.setVisible(near);
        if (near) smoke.update(dt, t);
      });
      this.map.scene.regions.select(m.id);
      this.others.setOwn(m.id, m.hall.x, m.hall.y);
      this.shell.root.classList.remove('no-city');
    }
    this.applyWorldAccess(c, m);
    if (this.store.layoutVersion !== this.renderedLayout) {
      this.renderedLayout = this.store.layoutVersion;
      const owned = ownedBits(c, m);
      this.city.set(owned, c.buildings, this.store.now(), cutBits(c, m));
      // newly bought land: the fog lifts from it
      this.fog?.set(m, owned, this.lastOwned >= 0 && c.ownedCount > this.lastOwned);
      this.lastOwned = c.ownedCount;
      this.updateClearings();
      if (this.mode.kind === 'expand') this.redrawExpand();
      if (this.mode.kind === 'build') {
        this.grid.draw(m, owned, this.blocked(c, m, this.mode.moveId ?? -1));
        this.placeGhost(false);
      }
      this.map.wake();
    }
    this.shell.setBuilders(busyBuilders(c, this.store.now()), builderCount(c));
    this.updateTimers();
    this.refreshSelection();
    const s = cityStats(c, m);
    this.shell.setTop({
      name: c.name,
      th: c.th,
      res: c.res,
      perHour: s.prod,
      crystals: c.crystals,
      pop: c.pop,
      housing: s.housing,
      happiness: s.happiness,
      cap: s.cap,
    });
    this.tutorial.update();
  }

  /** Before town hall 5 the camera stays over the player's region; then the whole world opens. */
  private applyWorldAccess(c: CityState, m: RegionMask): void {
    const open = c.th >= WORLD_TH;
    if (open === this.worldOpen) return;
    const first = this.worldOpen === null;
    this.worldOpen = open;
    if (open) {
      this.map.camera.setArea(null);
      this.fog?.setOutside(0.82);
      if (!first) this.shell.toast('Ратуша 5: открыт весь мир! Кнопка с глобусом покажет соседей.');
    } else {
      const pad = 0.35;
      const w = m.w * CELL_M;
      const hgt = m.h * CELL_M;
      this.map.camera.setArea({ x: m.x0 * CELL_M - w * pad, y: m.y0 * CELL_M - hgt * pad, width: w * (1 + 2 * pad), height: hgt * (1 + 2 * pad) });
      this.fog?.setOutside(0.94);
    }
    if (this.worldBtn) {
      this.worldBtn.classList.toggle('is-locked', !open);
      const lock = this.worldBtn.querySelector('small');
      if (lock) lock.hidden = open;
    }
  }

  /** Once a second: economy prediction, timers, progress bars. */
  private second(): void {
    this.store.tick();
    this.updateTimers();
    this.refreshSelection();
    this.shell.refresh();
    this.tutorial.update();
  }

  private onCamera(view: CameraView): void {
    this.others.update(view);
    if (this.mode.kind === 'build' && !this.mode.pinned) this.placeGhost();
    this.placePins();
  }

  private updateClearings(): void {
    const own = this.city?.clearings() ?? [];
    this.map.scene.trees.setClearings([...own, ...this.others.clearings()]);
  }

  /** Cells a new building cannot take: other buildings and standing trees. */
  private blocked(c: CityState, m: RegionMask, ignoreId: number): Uint8Array {
    const occ = occupancy(c, m, ignoreId);
    const cut = cutBits(c, m);
    for (let i = 0; i < m.w * m.h; i++) if (treeAt(m, cut, i)) setBit(occ, i);
    return occ;
  }

  bind(): void {
    this.map.camera.onChange((v) => this.onCamera(v));
    this.onCamera(this.map.camera.getView());
    this.secondTimer = window.setInterval(() => this.second(), 1000);
    this.worldTimer = window.setInterval(() => void this.loadWorld(), 120_000);
    const vp = this.map.camera.viewport;
    vp.on('clicked', (ev) => {
      if (this.drag?.moved) {
        this.drag = null;
        return;
      }
      const w = this.map.camera.screenToWorld(ev.screen.x, ev.screen.y);
      this.onTap(w.x, w.y);
    });
    // a building being placed follows the finger
    vp.on('pointerdown', (e) => {
      if (this.mode.kind === 'none' && this.selected?.kind === 'building') {
        const b = this.store.city?.buildings.find((x) => x.id === (this.selected as { id: number }).id);
        const p = this.map.camera.screenToWorld(e.global.x, e.global.y);
        if (b && !b.until) {
          const s = BUILDINGS[b.t].size;
          const fx = p.x / CELL_M - b.x;
          const fy = p.y / CELL_M - b.y;
          if (fx >= -0.2 && fy >= -0.2 && fx <= s + 0.2 && fy <= s + 0.2) {
            this.press = { id: b.id, x: e.global.x, y: e.global.y, dx: fx, dy: fy };
            vp.plugins.pause('drag');
          }
        }
        return;
      }
      if (this.mode.kind !== 'build') return;
      const p = this.map.camera.screenToWorld(e.global.x, e.global.y);
      const s = BUILDINGS[this.mode.t].size;
      const fx = p.x / CELL_M - this.mode.cx;
      const fy = p.y / CELL_M - this.mode.cy;
      const pad = s === 1 ? 0.6 : 0.25;
      if (fx < -pad || fy < -pad || fx > s + pad || fy > s + pad) return;
      this.drag = { dx: fx, dy: fy, moved: false };
      vp.plugins.pause('drag');
    });
    vp.on('pointermove', (e) => {
      if (this.press && !this.drag) {
        // the finger moved far enough: pick the building up
        if (Math.hypot(e.global.x - this.press.x, e.global.y - this.press.y) < 8) return;
        const b = this.store.city?.buildings.find((x) => x.id === this.press!.id);
        const press = this.press;
        this.press = null;
        if (!b) return;
        this.startBuild(b.t, b.id, true);
        vp.plugins.pause('drag');
        this.drag = { dx: press.dx, dy: press.dy, moved: true };
      }
      if (!this.drag || this.mode.kind !== 'build') return;
      const p = this.map.camera.screenToWorld(e.global.x, e.global.y);
      const cx = Math.round(p.x / CELL_M - this.drag.dx);
      const cy = Math.round(p.y / CELL_M - this.drag.dy);
      if (cx === this.mode.cx && cy === this.mode.cy) return;
      this.mode.cx = cx;
      this.mode.cy = cy;
      this.mode.pinned = true;
      this.drag.moved = true;
      haptic.select();
      this.placeGhost(false);
    });
    const stop = (): void => {
      if (this.press) {
        this.press = null;
        vp.plugins.resume('drag');
      }
      if (!this.drag) return;
      vp.plugins.resume('drag');
      if (!this.drag.moved) this.drag = null;
      else {
        window.setTimeout(() => (this.drag = null), 0);
        // a building carried to a good spot is put down at once (as in Clash of Clans)
        if (this.mode.kind === 'build' && this.mode.moveId !== undefined && this.okBtn && !this.okBtn.disabled) this.confirmBuild();
      }
    };
    vp.on('pointerup', stop);
    vp.on('pointerupoutside', stop);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.store.refresh().catch(() => undefined);
      else void this.store.flush();
    });
  }

  private async loadWorld(): Promise<void> {
    try {
      const [list, index] = await Promise.all([this.store.api.world(), this.regionIndex()]);
      this.others.setIndex(index);
      this.others.setCities(list.cities);
      this.onCamera(this.map.camera.getView());
    } catch {
      /* the map works without neighbours */
    }
  }

  private indexCache: RegionIndexEntry[] | null = null;
  private async regionIndex(): Promise<RegionIndexEntry[]> {
    if (this.indexCache) return this.indexCache;
    const q = new URLSearchParams(location.search);
    const base = (q.get('api') ?? '.').replace(/\/$/, '');
    const r = await fetch(`${base}/regions/index.json`);
    const j = (await r.json()) as { regions: RegionIndexEntry[] };
    this.indexCache = j.regions;
    return j.regions;
  }

  // ------------------------------------------------------------------ taps
  private onTap(wx: number, wy: number): void {
    const m = this.store.mask;
    if (this.mode.kind === 'build') {
      if (!m) return;
      const s = BUILDINGS[this.mode.t].size;
      this.mode.cx = Math.floor(wx / CELL_M - s / 2 + 0.5);
      this.mode.cy = Math.floor(wy / CELL_M - s / 2 + 0.5);
      this.mode.pinned = true;
      haptic.select();
      this.placeGhost(false);
      return;
    }
    if (this.mode.kind === 'expand') {
      const p = this.plotAt(wx, wy);
      if (p) this.pickPlot(p);
      return;
    }
    const b = this.city?.pick(wx, wy);
    if (b) {
      haptic.tap();
      this.select({ kind: 'building', id: b.id });
      return;
    }
    const c = this.store.city;
    if (c && m) {
      const x = Math.floor(wx / CELL_M) - m.x0;
      const y = Math.floor(wy / CELL_M) - m.y0;
      const i = x >= 0 && y >= 0 && x < m.w && y < m.h ? y * m.w + x : -1;
      if (i >= 0 && getBit(ownedBits(c, m), i) && treeAt(m, cutBits(c, m), i)) {
        haptic.tap();
        this.select({ kind: 'tree', i });
        return;
      }
    }
    if (this.selected) {
      this.select(null);
      return;
    }
    if (this.worldOpen) {
      const other = this.others.cityNear(wx, wy, this.map.camera.getView().scale);
      if (other) {
        haptic.tap();
        this.shell.openSheet(otherCityScreen(this, other, () => this.flyToRegion(other)));
      }
    }
  }

  private flyToRegion(c: WorldCitySummary): void {
    void this.regionIndex().then((idx) => {
      const e = idx[c.r];
      if (e) this.map.camera.flyTo((e.hx + 2) * CELL_M, (e.hy + 2) * CELL_M, 0.6, true);
    });
  }

  // ------------------------------------------------------------------ Game API
  openTab(t: Tab): void {
    if (this.mode.kind !== 'none') this.endMode();
    if (!this.store.city && t !== 'map') {
      this.shell.toast('Сначала основайте деревню');
      this.shell.setTab('map');
      return;
    }
    if (t === 'land') {
      this.startExpand();
      return;
    }
    this.shell.setTab(t);
    switch (t) {
      case 'map':
        this.shell.closeSheet();
        break;
      case 'build':
        this.shell.openSheet(buildScreen(this));
        break;
      case 'market':
        this.shell.openSheet(marketScreen(this));
        break;
      case 'city':
        this.shell.openSheet(cityScreen(this));
        break;
      case 'profile':
        this.shell.openSheet(profileScreen(this));
        break;
    }
    this.tutorial.update();
  }

  openBuilding(id: number): void {
    this.shell.setTab('map');
    this.shell.openSheet(buildingScreen(this, id));
  }

  flyHome(): void {
    this.flyToCity(false);
  }

  togglePerf(): void {
    this.perfToggle();
  }

  async buyPack(pack: string): Promise<void> {
    try {
      const { link } = await this.store.api.invoice(pack);
      let status: string;
      if (link.startsWith('mock-invoice:')) {
        // dev mock: pretend Telegram charged the stars
        const t = this.store.api.t as unknown as { pay?: (p: string) => void };
        t.pay?.(pack);
        status = 'paid';
      } else if (tg()?.openInvoice) status = await openInvoice(link);
      else {
        window.open(link, '_blank');
        status = 'pending';
      }
      if (status === 'paid') {
        haptic.ok();
        this.shell.toast('Кристаллы зачислены');
        await this.store.refresh();
        this.shell.refresh();
      } else if (status === 'failed') this.shell.toast('Оплата не прошла', true);
    } catch (err) {
      this.shell.toast(err instanceof ApiError ? errorText(err.code, err.message) : 'Оплата сейчас недоступна', true);
    }
  }

  // ------------------------------------------------------------------ build mode
  startBuild(t: BuildingType, moveId?: number, fromDrag = false): void {
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return;
    this.endMode();
    this.select(null);
    if (moveId !== undefined) this.city?.setMoving(moveId);
    const moving = moveId !== undefined ? c.buildings.find((b) => b.id === moveId) : undefined;
    this.mode = { kind: 'build', t, cx: moving?.x ?? 0, cy: moving?.y ?? 0, pinned: !!moving, moveId };
    const d = BUILDINGS[t];
    this.shell.setTab(moving ? 'map' : 'build');
    this.shell.openMode(moving ? `${d.name}: новое место` : d.name, () => this.endMode());
    this.shell.root.classList.add('is-placing');
    this.ghost.show(t, moving?.lvl ?? 1);
    this.grid.draw(m, ownedBits(c, m), this.blocked(c, m, moveId ?? -1));
    // ✓ and ✗ right under the building
    const pin = h('div', 't-pin t-confirm', this.shell.pins);
    btn(pin, 'no', UI_SVG.close, () => {
      haptic.tap();
      this.endMode();
    }).setAttribute('aria-label', 'Отмена');
    this.okBtn = btn(pin, 'ok', UI_SVG.check, () => this.confirmBuild());
    this.okBtn.setAttribute('aria-label', moving ? 'Поставить' : 'Построить');
    this.confirmPin = pin;
    const v = this.map.camera.getView();
    if (moving && !fromDrag) this.map.camera.flyTo((moving.x + d.size / 2) * CELL_M, (moving.y + d.size / 2) * CELL_M + 30, Math.max(1, v.scale), true);
    else if (v.scale < 0.8) this.flyToCity(false, 1.05);
    if (!moving) {
      // start on the free spot nearest to the middle of the screen
      const r = this.map.app.renderer.screen;
      const p = this.map.camera.screenToWorld(r.width / 2, r.height * 0.42);
      const cx = Math.floor(p.x / CELL_M - d.size / 2 + 0.5);
      const cy = Math.floor(p.y / CELL_M - d.size / 2 + 0.5);
      const spot = placementError(c, m, t, cx, cy) ? nearestFreeSpot(c, m, t, cx, cy) : { x: cx, y: cy };
      if (!spot) this.shell.toast('Свободного места нет: срубите деревья или купите землю', true);
      this.mode.cx = spot?.x ?? cx;
      this.mode.cy = spot?.y ?? cy;
      this.mode.pinned = true;
    }
    this.placeGhost(false);
    this.tutorial.update();
  }

  startMove(id: number): void {
    const b = this.store.city?.buildings.find((x) => x.id === id);
    if (!b || b.until) return;
    this.shell.closeSheet();
    this.startBuild(b.t, id);
  }

  /** Position the ghost: at the tapped cell, or under the screen centre. */
  private placeGhost(followCentre = true): void {
    if (this.mode.kind !== 'build') return;
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return;
    const t = this.mode.t;
    const d = BUILDINGS[t];
    const s = d.size;
    if (followCentre && !this.mode.pinned) {
      const r = this.map.app.renderer.screen;
      const p = this.map.camera.screenToWorld(r.width / 2, r.height * 0.42);
      this.mode.cx = Math.floor(p.x / CELL_M - s / 2 + 0.5);
      this.mode.cy = Math.floor(p.y / CELL_M - s / 2 + 0.5);
    }
    const moveId = this.mode.moveId;
    const err = placementError(c, m, t, this.mode.cx, this.mode.cy, undefined, moveId !== undefined ? occupancy(c, m, moveId) : undefined);
    const block = moveId !== undefined ? null : buildBlock(c, t, this.store.now());
    this.ghost.place(this.mode.cx, this.mode.cy, !err, this.map.camera.getView().scale);
    const msg = this.shell.modeMsg;
    msg.className = 't-mode__msg';
    if (err === 'not_owned') {
      msg.textContent = 'Здесь не ваша земля. Перетащите здание на свои клетки.';
      msg.classList.add('bad');
    } else if (err === 'occupied') {
      msg.textContent = 'Место занято. Перетащите здание на светлые клетки.';
      msg.classList.add('bad');
    } else if (err === 'trees') {
      msg.textContent = 'Мешают деревья. Срубите их (нажмите на дерево) или выберите другое место.';
      msg.classList.add('bad');
    } else if (block === 'no_builder') {
      msg.textContent = 'Все строители заняты — дождитесь окончания стройки.';
      msg.classList.add('bad');
    } else if (block === 'no_money' || block === 'no_crystals') {
      msg.textContent = block === 'no_crystals' ? 'Не хватает кристаллов.' : 'Не хватает ресурсов.';
      msg.classList.add('bad');
    } else if (block) {
      msg.textContent = ERRORS[block] ?? block;
      msg.classList.add('bad');
    } else msg.textContent = `Двигайте пальцем · ${s}×${s} клетки · зелёный — можно ставить`;
    if (this.okBtn) this.okBtn.disabled = !!err || !!block;
    this.placePins();
    this.map.wake();
  }

  /** Keep the map-pinned DOM bits (✓/✗, price tags, timers) on their spots. */
  private placePins(): void {
    const cam = this.map.camera;
    this.placeTimers();
    this.placeHint();
    if (this.confirmPin && this.mode.kind === 'build') {
      const s = BUILDINGS[this.mode.t].size;
      // the lowest corner of the footprint on screen, a little below it
      const p = cam.worldToScreen((this.mode.cx + s) * CELL_M, (this.mode.cy + s) * CELL_M);
      this.confirmPin.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y + 74)}px) translate(-50%, -100%)`;
    }
    if (this.tags.size) {
      const scale = cam.getView().scale;
      const show = scale > 0.32;
      for (const p of this.plots) {
        const tag = this.tags.get(p.key);
        if (!tag) continue;
        tag.hidden = !show;
        if (!show) continue;
        const q = cam.worldToScreen(p.cx, p.cy);
        tag.style.transform = `translate(${Math.round(q.x)}px, ${Math.round(q.y)}px) translate(-50%, -50%)`;
      }
    }
  }

  private confirmBuild(): void {
    if (this.mode.kind !== 'build') return;
    const { t, cx, cy, moveId } = this.mode;
    const r = moveId !== undefined ? this.store.act({ type: 'move', id: moveId, x: cx, y: cy }) : this.store.act({ type: 'build', t, x: cx, y: cy });
    if (!r.ok) {
      this.shell.toast(ERRORS[r.error] ?? r.error, true);
      return;
    }
    haptic.ok();
    const instant = BUILDINGS[t].category === 'decor' || t === 'builder';
    this.shell.toast(moveId !== undefined ? `${BUILDINGS[t].name}: на новом месте` : instant ? `${BUILDINGS[t].name}: готово` : `${BUILDINGS[t].name}: стройка началась`);
    this.endMode();
  }

  // ------------------------------------------------------------------ selection (as in Clash of Clans)
  /** Select a building or a tree: a brass outline and the action bar; null clears it. */
  select(sel: { kind: 'building'; id: number } | { kind: 'tree'; i: number } | null): void {
    this.selected = sel;
    if (!sel) {
      this.city?.select(null, 1);
      this.shell.hideActions();
      this.map.wake();
      this.tutorial.update();
      return;
    }
    if (this.shell.sheetOpen) this.shell.closeSheet();
    this.refreshSelection(true);
    this.tutorial.update();
  }

  /** Redraw the outline and the buttons of the selection (costs and timers change). */
  private refreshSelection(force = false): void {
    const sel = this.selected;
    const c = this.store.city;
    const m = this.store.mask;
    if (!sel || !c || !m || this.mode.kind !== 'none') return;
    if (!force && !this.shell.actionsOpen) return;
    const now = this.store.now();
    const scale = this.map.camera.getView().scale;
    const free = busyBuilders(c, now) < builderCount(c);
    if (sel.kind === 'tree') {
      if (!treeAt(m, cutBits(c, m), sel.i)) return this.select(null);
      const x = (sel.i % m.w) + m.x0;
      const y = Math.floor(sel.i / m.w) + m.y0;
      this.city?.select({ x, y, size: 1 }, scale);
      const job = (c.cutting ?? []).find((j) => j.i === sel.i);
      const r = cutReward(m, sel.i);
      const cost = cutCost(c);
      const buttons: ActButton[] = [];
      if (!job)
        buttons.push({
          icon: UI_SVG.axe,
          label: 'Срубить',
          sub: costHtml(cost, c),
          kind: 'cut',
          act: 'cut',
          disabled: !free || !canAfford(c, cost),
          onClick: () => this.cutTree(sel.i),
        });
      this.shell.showActions(
        'Дерево',
        job ? `Рубят… осталось ${duration(job.until - now)}` : free ? `Мешает стройке. Даст ${r.wood} дерева${r.crystals ? ' и немного кристаллов' : ''}.` : 'Все строители заняты.',
        buttons,
      );
      return;
    }
    const b = c.buildings.find((x) => x.id === sel.id);
    if (!b) return this.select(null);
    const d = BUILDINGS[b.t];
    this.city?.select({ x: b.x, y: b.y, size: d.size }, scale);
    const buttons: ActButton[] = [];
    const info: ActButton = {
      icon: UI_SVG.info,
      label: 'Инфо',
      kind: 'info',
      onClick: () => (b.t === 'townhall' ? this.openTab('city') : this.openBuilding(b.id)),
    };
    buttons.push(info);
    let sub = '';
    if (b.t === 'townhall') {
      sub = `Уровень ${c.th}`;
      if (c.thUntil > now) {
        const price = finishCost(c.thUntil - now);
        sub = `Растёт до уровня ${c.th + 1}`;
        buttons.push({ icon: UI_SVG.bolt, label: 'Ускорить', sub: `${RES_SVG.crystals}${int(price)}`, kind: 'gem', onClick: () => this.finish(0, price) });
      } else if (c.th < TOWNHALL.maxLevel)
        buttons.push({ icon: UI_SVG.up, label: 'Улучшить', sub: 'ратушу', kind: 'up', act: 'th-up', onClick: () => this.openTab('city') });
    } else if (b.until > now) {
      const price = finishCost(b.until - now);
      sub = b.lvl === 0 ? 'Строится' : `Улучшается до уровня ${b.lvl + 1}`;
      buttons.push({ icon: UI_SVG.bolt, label: 'Ускорить', sub: `${RES_SVG.crystals}${int(price)}`, kind: 'gem', act: 'finish', onClick: () => this.finish(b.id, price) });
    } else {
      sub = d.maxLevel > 1 ? `Уровень ${b.lvl}` : '';
      if (d.maxLevel > 1) {
        if (b.lvl >= d.maxLevel) buttons.push({ icon: UI_SVG.up, label: 'Максимум', kind: 'up', disabled: true, onClick: () => undefined });
        else if (b.lvl >= maxLevelAt(b.t, c.th))
          buttons.push({ icon: UI_SVG.lock, label: 'Улучшить', sub: 'нужна ратуша выше', kind: 'up', disabled: true, onClick: () => undefined });
        else {
          const cost = buildingCost(b.t, b.lvl + 1);
          buttons.push({
            icon: UI_SVG.up,
            label: 'Улучшить',
            sub: costHtml(cost, c),
            kind: 'up',
            act: 'upgrade',
            onClick: () => this.openBuilding(b.id),
          });
        }
      }
      sub = sub ? `${sub} · перетащите, чтобы переставить` : 'Перетащите, чтобы переставить';
    }
    this.shell.showActions(d.name, sub, buttons);
  }

  private cutTree(i: number): void {
    const r = this.store.act({ type: 'cut', i }, true);
    if (!r.ok) {
      this.shell.toast(ERRORS[r.error] ?? r.error, true);
      return;
    }
    haptic.ok();
    this.select(null);
    this.updateTimers();
  }

  private finish(id: number, price: number): void {
    const c = this.store.city;
    if (!c) return;
    if (c.crystals < price) {
      this.shell.toast('Не хватает кристаллов', true);
      this.openTab('profile');
      return;
    }
    const r = this.store.act({ type: 'finish', id }, true);
    if (!r.ok) {
      this.shell.toast(ERRORS[r.error] ?? r.error, true);
      return;
    }
    haptic.heavy();
    this.shell.toast('Готово!');
    this.refreshSelection(true);
  }

  // ------------------------------------------------------------------ timers over constructions
  private updateTimers(): void {
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return;
    const now = this.store.now();
    const want = new Map<string, { left: number; total: number }>();
    for (const b of c.buildings) {
      if (b.t === 'townhall' || b.until <= now) continue;
      want.set(`b${b.id}`, { left: b.until - now, total: buildHours(b.t, b.lvl + 1) * 3_600_000 });
    }
    if (c.thUntil > now) want.set('th', { left: c.thUntil - now, total: (TOWNHALL.hours[c.th - 1] ?? 1) * 3_600_000 });
    for (const j of c.cutting ?? []) if (j.until > now) want.set(`t${j.i}`, { left: j.until - now, total: CUT.seconds * 1000 });
    for (const [k, el] of this.timers)
      if (!want.has(k)) {
        el.remove();
        this.timers.delete(k);
      }
    for (const [k, v] of want) {
      let el = this.timers.get(k);
      if (!el) {
        el = h('div', 't-pin t-timer', this.shell.pins);
        h('b', '', el);
        h('i', '', h('span', 't-timer__bar', el));
        this.timers.set(k, el);
      }
      (el.firstChild as HTMLElement).textContent = duration(v.left);
      ((el.lastChild as HTMLElement).firstChild as HTMLElement).style.transform = `scaleX(${Math.max(0.02, Math.min(1, 1 - v.left / v.total)).toFixed(3)})`;
    }
    this.placeTimers();
  }

  private placeTimers(): void {
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m || !this.timers.size) return;
    const cam = this.map.camera;
    const scale = cam.getView().scale;
    const show = scale > 0.22;
    for (const [k, el] of this.timers) {
      el.hidden = !show;
      if (!show) continue;
      let wx = 0;
      let wy = 0;
      let lift = 0;
      if (k === 'th' || k.startsWith('b')) {
        const b = k === 'th' ? c.buildings.find((x) => x.t === 'townhall') : c.buildings.find((x) => `b${x.id}` === k);
        if (!b) continue;
        const half = (BUILDINGS[b.t].size * CELL_M) / 2;
        wx = b.x * CELL_M + half;
        wy = b.y * CELL_M + half;
        lift = this.city?.topOffset(b) ?? -20;
      } else {
        const i = Number(k.slice(1));
        wx = ((i % m.w) + m.x0 + 0.5) * CELL_M;
        wy = (Math.floor(i / m.w) + m.y0 + 0.5) * CELL_M;
        lift = -24;
      }
      const p = cam.worldToScreen(wx, wy);
      el.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y + lift * scale - 4)}px) translate(-50%, -100%)`;
    }
  }

  // ------------------------------------------------------------------ tutorial helpers
  /** The tree cell selected right now, or null. */
  currentSelectedTree(): number | null {
    return this.selected?.kind === 'tree' ? this.selected.i : null;
  }

  /** A pulsing ring over the nearest standing tree on the player's land (the tutorial points at it). */
  treeHint(show: boolean): HTMLElement | null {
    if (!show) {
      this.hint?.remove();
      this.hint = null;
      return null;
    }
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return null;
    const owned = ownedBits(c, m);
    const cut = cutBits(c, m);
    const hall = c.buildings.find((b) => b.t === 'townhall');
    const hx = (hall?.x ?? m.hall.x) + 1 - m.x0;
    const hy = (hall?.y ?? m.hall.y) + 1 - m.y0;
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < m.w * m.h; i++) {
      if (!getBit(owned, i) || !treeAt(m, cut, i) || (c.cutting ?? []).some((j) => j.i === i)) continue;
      const d = ((i % m.w) - hx) ** 2 + (Math.floor(i / m.w) - hy) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return this.treeHint(false);
    if (!this.hint) this.hint = h('div', 't-pin t-hint', this.shell.pins);
    this.hint.dataset.i = String(best);
    this.placeHint();
    return this.hint;
  }

  private placeHint(): void {
    const m = this.store.mask;
    if (!this.hint || !m) return;
    const i = Number(this.hint.dataset.i);
    const p = this.map.camera.worldToScreen(((i % m.w) + m.x0 + 0.5) * CELL_M, (Math.floor(i / m.w) + m.y0 + 0.5) * CELL_M);
    this.hint.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px) translate(-50%, -50%)`;
  }

  /** Is there a free spot for `t` on the player's land (trees and buildings considered)? */
  hasRoomFor(t: BuildingType): boolean {
    const c = this.store.city;
    const m = this.store.mask;
    return !!c && !!m && freeSpot(c, m, t) !== null;
  }

  /** Any standing tree on owned land? */
  hasOwnTrees(): boolean {
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return false;
    const owned = ownedBits(c, m);
    const cut = cutBits(c, m);
    for (let i = 0; i < m.w * m.h; i++) if (getBit(owned, i) && treeAt(m, cut, i)) return true;
    return false;
  }

  // ------------------------------------------------------------------ land
  startExpand(): void {
    const c = this.store.city;
    if (!c) return;
    this.endMode();
    this.mode = { kind: 'expand', picked: null, pay: 'coins' };
    this.shell.setTab('land');
    this.shell.openMode('Новая земля', () => this.endMode());
    if (this.map.camera.getView().scale < 0.5) this.flyToCity(false, 0.62);
    this.redrawExpand();
    this.tutorial.update();
  }

  private plotAt(wx: number, wy: number): Plot | null {
    const m = this.store.mask;
    if (!m) return null;
    const x = Math.floor(wx / CELL_M) - m.x0;
    const y = Math.floor(wy / CELL_M) - m.y0;
    const i = y * m.w + x;
    if (x < 0 || y < 0 || x >= m.w || y >= m.h) return null;
    return this.plots.find((p) => p.cells.includes(i)) ?? null;
  }

  private pickPlot(p: Plot): void {
    if (this.mode.kind !== 'expand') return;
    this.mode.picked = this.mode.picked?.key === p.key ? null : p;
    haptic.select();
    this.redrawExpand();
  }

  private redrawExpand(): void {
    if (this.mode.kind !== 'expand') return;
    const c = this.store.city!;
    const m = this.store.mask!;
    this.plots = frontierPlots(m, ownedBits(c, m));
    const was = this.mode.picked;
    const picked = was ? (this.plots.find((p) => p.key === was.key) ?? null) : null;
    this.mode.picked = picked;
    this.plotsView.draw(m, this.plots, picked?.key ?? -1);
    // price tags
    const keep = new Set<number>();
    for (const p of this.plots) {
      keep.add(p.key);
      let tag = this.tags.get(p.key);
      if (!tag) {
        tag = h('button', 't-pin t-tag', this.shell.pins);
        tag.type = 'button';
        this.tags.set(p.key, tag);
      }
      const price = landCost(c.ownedCount, m.cells, p.cells.length);
      tag.innerHTML = `${RES_SVG.coins}${num(price)}`;
      tag.classList.toggle('is-on', picked?.key === p.key);
      tag.classList.toggle('is-poor', c.res.coins < price);
      tag.onclick = () => this.pickPlot(p);
    }
    for (const [k, tag] of this.tags)
      if (!keep.has(k)) {
        tag.remove();
        this.tags.delete(k);
      }
    // the mode bar: what is picked and the two ways to pay
    const msg = this.shell.modeMsg;
    const tools = this.shell.modeTools;
    tools.replaceChildren();
    msg.className = 't-mode__msg';
    const share = (c.ownedCount / m.cells) * 100;
    if (!picked) {
      msg.textContent = this.plots.length
        ? `У вас ${share.toFixed(1).replace('.', ',')}% участка. Выберите участок с ценником рядом со своей землёй.`
        : 'Вся земля участка уже ваша.';
    } else {
      const n = picked.cells.length;
      const coins = landCost(c.ownedCount, m.cells, n);
      const crystals = landCrystals(c.ownedCount, m.cells, n);
      msg.textContent = `Участок: ${n} ${plural(n, 'клетка', 'клетки', 'клеток')} по 16×16 м. Туман над ним рассеется.`;
      const a = btn(tools, 't-btn', `${RES_SVG.coins}Купить за ${num(coins)}`, () => this.buyPlot('coins'));
      a.dataset.act = 'buy-coins';
      a.disabled = c.res.coins < coins;
      const b = btn(tools, 't-btn gold', `${RES_SVG.crystals}${int(crystals)}`, () => this.buyPlot('crystals'));
      b.style.flex = '0 0 auto';
      b.disabled = c.crystals < crystals;
    }
    this.placePins();
    this.map.wake();
  }

  private buyPlot(pay: 'coins' | 'crystals'): void {
    if (this.mode.kind !== 'expand' || !this.mode.picked) return;
    const cells = this.mode.picked.cells;
    const r = this.store.act({ type: 'land', cells, pay }, true);
    if (!r.ok) {
      this.shell.toast(ERRORS[r.error] ?? r.error, true);
      return;
    }
    haptic.ok();
    this.shell.toast(`Земля ваша: +${cells.length} ${plural(cells.length, 'клетка', 'клетки', 'клеток')}`);
    this.mode.picked = null;
    this.redrawExpand();
    this.tutorial.update();
  }

  private endMode(): void {
    if (this.mode.kind === 'expand') {
      this.plotsView.hide();
      for (const t of this.tags.values()) t.remove();
      this.tags.clear();
      this.plots = [];
    }
    if (this.mode.kind === 'build') {
      this.ghost.hide();
      this.grid.hide();
    }
    this.city?.setMoving(-1);
    this.confirmPin?.remove();
    this.confirmPin = this.okBtn = null;
    if (this.drag) this.map.camera.viewport.plugins.resume('drag');
    this.drag = null;
    this.mode = { kind: 'none' };
    this.shell.closeMode();
    this.shell.setTab('map');
    this.map.wake();
    this.tutorial.update();
  }

  // ------------------------------------------------------------------ camera
  private flyToCity(cinematic: boolean, scale = 0.95): void {
    const c = this.store.city;
    const m = this.store.mask;
    if (!c || !m) return;
    if (cinematic) scale = 1.3;
    // the town hall, shown a little above the middle of the screen
    const hall = c.buildings.find((b) => b.t === 'townhall');
    const x = hall ? (hall.x + 1.5) * CELL_M : (m.start.x + m.start.w / 2) * CELL_M;
    const y = (hall ? (hall.y + 1.5) * CELL_M : (m.start.y + m.start.h / 2) * CELL_M) + (cinematic ? 110 : 40) / scale;
    if (!cinematic) {
      this.map.camera.flyTo(x, y, scale, true);
      return;
    }
    // a slow descent from the continent to the plot
    const vp = this.map.camera.viewport;
    this.map.camera.fitWorld(false);
    window.setTimeout(() => {
      vp.animate({ position: this.map.camera.toPlane(x, y), scale: 0.12, time: 1300, ease: 'easeInOutSine' });
      window.setTimeout(() => {
        vp.animate({ position: this.map.camera.toPlane(x, y), scale, time: 1500, ease: 'easeOutCubic' });
        const label = this.shell.plotLabel;
        label.replaceChildren();
        h('b', '', label, c.name);
        h('small', '', label, `участок № ${c.regionId + 1}`);
        label.classList.add('is-on');
        window.setTimeout(() => label.classList.remove('is-on'), 2600);
      }, 1350);
    }, 150);
  }

  private sideButtons(): void {
    const side = this.shell.side;
    this.worldBtn = btn(side, 't-round', `${UI_SVG.globe}<small>${UI_SVG.lock.replace('class="ic', 'class="ic ic-lock')} 5</small>`, () => {
      if (!this.worldOpen) {
        haptic.error();
        this.shell.toast(`Весь мир откроется на ратуше ${WORLD_TH} уровня. Пока вокруг туман.`);
        return;
      }
      haptic.tap();
      this.map.camera.fitWorld();
    });
    this.worldBtn.setAttribute('aria-label', 'Весь мир');
    const home = btn(side, 't-round', UI_SVG.home, () => {
      haptic.tap();
      this.flyHome();
    });
    home.setAttribute('aria-label', 'К моей деревне');
  }

  destroy(): void {
    window.clearInterval(this.secondTimer);
    window.clearInterval(this.worldTimer);
    this.tutorial.destroy();
  }
}

/** The free, owned spot for a building of type t closest to (cx, cy), searched in rings. */
function nearestFreeSpot(c: CityState, m: RegionMask, t: BuildingType, cx: number, cy: number): { x: number; y: number } | null {
  const owned = ownedBits(c, m);
  const occ = occupancy(c, m);
  for (let r = 1; r < 80; r++)
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (!placementError(c, m, t, cx + dx, cy + dy, owned, occ)) return { x: cx + dx, y: cy + dy };
      }
  return null;
}

/** A cost line as html for an action button. */
function costHtml(cost: Parameters<typeof costLine>[1], c: CityState): string {
  const box = document.createElement('span');
  costLine(box, cost, c);
  return box.innerHTML;
}
