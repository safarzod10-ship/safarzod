/**
 * Map overlays for the two editing modes:
 * - Ghost: the building being placed, snapped to the grid, tinted by validity.
 * - PlotsOverlay: plots of land for sale next to the player's.
 * - PlacementGrid: the owned cells while placing, free or taken.
 */
import { CanvasSource, Container, Graphics, Sprite, Texture } from 'pixi.js';
import { getBit } from '../../game/bits.ts';
import { BUILDINGS, CELL_M, type BuildingType } from '../../game/config.ts';
import type { RegionMask } from '../../game/rules.ts';
import type { BuildingAtlas } from './atlas.ts';

export class Ghost {
  readonly container = new Container({ label: 'ghost' });
  private readonly sprite = new Sprite();
  private readonly frame = new Graphics();
  private readonly atlas: BuildingAtlas;
  private type: BuildingType | null = null;
  private lvl = 1;

  constructor(atlas: BuildingAtlas, overlay: Container) {
    this.atlas = atlas;
    this.container.eventMode = 'none';
    this.sprite.alpha = 0.85;
    this.container.addChild(this.frame, this.sprite);
    this.container.visible = false;
    overlay.addChild(this.container);
  }

  show(t: BuildingType, lvl = 1): void {
    this.type = t;
    this.lvl = Math.max(1, lvl);
    this.container.visible = true;
  }

  hide(): void {
    this.type = null;
    this.container.visible = false;
  }

  /** @param scale camera scale, keeps the frame line ~2 px on screen */
  place(cx: number, cy: number, valid: boolean, scale: number): void {
    if (!this.type) return;
    const s = BUILDINGS[this.type].size * CELL_M;
    const x = cx * CELL_M;
    const y = cy * CELL_M;
    this.atlas.apply(this.sprite, this.atlas.key(this.type, this.lvl), x + s / 2, y + s / 2);
    this.sprite.tint = valid ? 0xffffff : 0xffb4a8;
    const lw = 2.5 / scale;
    const col = valid ? 0x5fb544 : 0xd0553a;
    this.frame
      .clear()
      .rect(x, y, s, s)
      .fill({ color: col, alpha: 0.32 })
      .rect(x, y, s, s)
      .stroke({ color: col, width: lw, alpha: 0.95 });
    // grid ticks so the footprint reads as cells
    const n = BUILDINGS[this.type].size;
    for (let i = 1; i < n; i++) {
      this.frame.moveTo(x + i * CELL_M, y).lineTo(x + i * CELL_M, y + s);
      this.frame.moveTo(x, y + i * CELL_M).lineTo(x + s, y + i * CELL_M);
    }
    this.frame.stroke({ color: 0xffffff, width: lw * 0.5, alpha: 0.5 });
  }
}

/** Side of a plot of land sold at once, in cells. */
export const PLOT = 4;

export interface Plot {
  /** plot key: (py * 10000 + px) in plot coordinates */
  key: number;
  /** cells to buy (indices into the region bbox) */
  cells: number[];
  /** centre in world units */
  cx: number;
  cy: number;
}

/**
 * The land around the player's, cut into 4x4 plots aligned to the world
 * grid. A plot can be bought when it touches owned land; only its buildable
 * cells that connect to the owned land are sold.
 */
export function frontierPlots(m: RegionMask, owned: Uint8Array): Plot[] {
  const byKey = new Map<number, number[]>();
  const touches = (i: number): boolean => {
    const x = i % m.w;
    return (x > 0 && getBit(owned, i - 1)) || (x < m.w - 1 && getBit(owned, i + 1)) || (i >= m.w && getBit(owned, i - m.w)) || (i + m.w < m.w * m.h && getBit(owned, i + m.w));
  };
  for (let y = 0; y < m.h; y++)
    for (let x = 0; x < m.w; x++) {
      const i = y * m.w + x;
      if (!getBit(m.build, i) || getBit(owned, i)) continue;
      const key = Math.floor((y + m.y0) / PLOT) * 10000 + Math.floor((x + m.x0) / PLOT);
      let list = byKey.get(key);
      if (!list) byKey.set(key, (list = []));
      list.push(i);
    }
  const out: Plot[] = [];
  for (const [key, cells] of byKey) {
    const inPlot = new Set(cells);
    const reached = new Set<number>();
    const queue: number[] = [];
    for (const i of cells)
      if (touches(i)) {
        reached.add(i);
        queue.push(i);
      }
    if (!queue.length) continue;
    while (queue.length) {
      const i = queue.pop()!;
      const x = i % m.w;
      for (const j of [x > 0 ? i - 1 : -1, x < m.w - 1 ? i + 1 : -1, i - m.w, i + m.w])
        if (j >= 0 && inPlot.has(j) && !reached.has(j)) {
          reached.add(j);
          queue.push(j);
        }
    }
    const list = [...reached];
    let sx = 0;
    let sy = 0;
    for (const i of list) {
      sx += (i % m.w) + m.x0 + 0.5;
      sy += Math.floor(i / m.w) + m.y0 + 0.5;
    }
    out.push({ key, cells: list, cx: (sx / list.length) * CELL_M, cy: (sy / list.length) * CELL_M });
  }
  return out;
}

const PX = 8; // overlay canvas pixels per cell

/** Plots for sale around the player's land; the picked one glows brass. */
export class PlotsOverlay {
  private readonly sprite = new Sprite();
  private source: CanvasSource | null = null;
  private canvas: HTMLCanvasElement | null = null;

  constructor(overlay: Container) {
    this.sprite.eventMode = 'none';
    this.sprite.visible = false;
    overlay.addChild(this.sprite);
  }

  hide(): void {
    this.sprite.visible = false;
  }

  draw(m: RegionMask, plots: Plot[], picked: number): void {
    const ctx = this.prepare(m);
    for (const p of plots) {
      const on = p.key === picked;
      for (const i of p.cells) {
        const x = i % m.w;
        const y = (i - x) / m.w;
        ctx.fillStyle = on ? 'rgba(240, 207, 122, 0.62)' : 'rgba(255, 246, 214, 0.26)';
        ctx.fillRect(x * PX, y * PX, PX, PX);
      }
      // the plot's outline: edges between its cells and the rest
      const set = new Set(p.cells);
      ctx.fillStyle = on ? 'rgba(255, 236, 170, 1)' : 'rgba(255, 246, 214, 0.75)';
      for (const i of p.cells) {
        const x = i % m.w;
        const y = (i - x) / m.w;
        if (!set.has(i - 1) || x === 0) ctx.fillRect(x * PX, y * PX, 1, PX);
        if (!set.has(i + 1) || x === m.w - 1) ctx.fillRect(x * PX + PX - 1, y * PX, 1, PX);
        if (!set.has(i - m.w)) ctx.fillRect(x * PX, y * PX, PX, 1);
        if (!set.has(i + m.w)) ctx.fillRect(x * PX, y * PX + PX - 1, PX, 1);
      }
    }
    this.source!.update();
    this.sprite.visible = true;
  }

  private prepare(m: RegionMask): CanvasRenderingContext2D {
    if (!this.canvas || this.canvas.width !== m.w * PX || this.canvas.height !== m.h * PX) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = m.w * PX;
      this.canvas.height = m.h * PX;
      this.source?.destroy();
      this.source = new CanvasSource({ resource: this.canvas, scaleMode: 'linear' });
      this.sprite.texture = new Texture({ source: this.source });
      this.sprite.position.set(m.x0 * CELL_M, m.y0 * CELL_M);
      this.sprite.scale.set(CELL_M / PX);
    }
    const ctx = this.canvas.getContext('2d')!;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    return ctx;
  }
}

/** While placing: the grid of owned cells, free ones light, taken ones dim red. */
export class PlacementGrid {
  private readonly sprite = new Sprite();
  private source: CanvasSource | null = null;
  private canvas: HTMLCanvasElement | null = null;

  constructor(overlay: Container) {
    this.sprite.eventMode = 'none';
    this.sprite.visible = false;
    overlay.addChildAt(this.sprite, 0);
  }

  hide(): void {
    this.sprite.visible = false;
  }

  draw(m: RegionMask, owned: Uint8Array, occ: Uint8Array): void {
    if (!this.canvas || this.canvas.width !== m.w * PX || this.canvas.height !== m.h * PX) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = m.w * PX;
      this.canvas.height = m.h * PX;
      this.source?.destroy();
      this.source = new CanvasSource({ resource: this.canvas, scaleMode: 'linear' });
      this.sprite.texture = new Texture({ source: this.source });
      this.sprite.position.set(m.x0 * CELL_M, m.y0 * CELL_M);
      this.sprite.scale.set(CELL_M / PX);
    }
    const ctx = this.canvas.getContext('2d')!;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    for (let y = 0; y < m.h; y++)
      for (let x = 0; x < m.w; x++) {
        const i = y * m.w + x;
        if (!getBit(owned, i)) continue;
        const busy = getBit(occ, i);
        ctx.fillStyle = busy ? 'rgba(208, 85, 58, 0.16)' : 'rgba(255, 255, 240, 0.13)';
        ctx.fillRect(x * PX, y * PX, PX, PX);
        ctx.fillStyle = busy ? 'rgba(208, 85, 58, 0.22)' : 'rgba(255, 255, 240, 0.42)';
        ctx.fillRect(x * PX, y * PX, PX, 1);
        ctx.fillRect(x * PX, y * PX, 1, PX);
      }
    this.source!.update();
    this.sprite.visible = true;
  }
}
