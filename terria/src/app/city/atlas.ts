/**
 * Building and tree pictures (hand-made 2:1 isometric art, packed by
 * tools/art/pack.mjs into a WebP atlas).
 *
 * A sprite is drawn inside the turned, squashed world container, so it is
 * turned and stretched back: the picture already is the isometric view.
 * (ax, ay) is the pixel of the lot centre; it becomes the sprite anchor.
 */
import { ImageSource, Rectangle, Sprite, Texture } from 'pixi.js';
import { CAMERA } from '../../core/config.ts';
import { BUILDINGS, CELL_M, type BuildingType } from '../../game/config.ts';

interface Frame {
  p: number;
  x: number;
  y: number;
  w: number;
  h: number;
  ax: number;
  ay: number;
  /** width of the lot diamond in the picture, px */
  dw: number;
  /** named points for effects (chimney tops, flag), sprite px */
  pt?: Record<string, [number, number]>;
}
interface AtlasJson {
  pages: string[];
  sprites: Record<string, Frame>;
}

export class BuildingAtlas {
  private json: AtlasJson | null = null;
  private readonly bitmaps: (ImageBitmap | undefined)[] = [];
  private readonly sources: (ImageSource | undefined)[] = [];
  private readonly textures = new Map<string, Texture>();
  private readonly pageListeners: (() => void)[] = [];
  /** Resolves with the first page (every building's first levels); the rest follow in the background. */
  readonly ready: Promise<void>;

  constructor(base = './models/') {
    this.ready = this.load(base);
  }

  private async load(base: string): Promise<void> {
    const json = (await (await fetch(base + 'atlas.json')).json()) as AtlasJson;
    await this.loadPage(base, json, 0);
    this.json = json;
    // the packer puts low levels first: later pages hold the grand buildings of
    // older cities, which show their highest loaded level until the page arrives
    void (async () => {
      for (let i = 1; i < json.pages.length; i++) {
        try {
          await this.loadPage(base, json, i);
        } catch (e) {
          console.warn('atlas page failed', json.pages[i], e);
          continue;
        }
        for (const cb of this.pageListeners) cb();
      }
    })();
  }

  private async loadPage(base: string, json: AtlasJson, i: number): Promise<void> {
    // Premultiplied when decoded: WebGL ignores its premultiply-on-upload flag
    // for ImageBitmap, and straight alpha drawn as premultiplied gives every
    // soft edge a light halo.
    const b = await createImageBitmap(await (await fetch(base + json.pages[i])).blob(), { premultiplyAlpha: 'premultiply' });
    this.bitmaps[i] = b;
    this.sources[i] = new ImageSource({ resource: b, autoGenerateMipmaps: true, scaleMode: 'linear', alphaMode: 'premultiplied-alpha' });
  }

  /** Called whenever another atlas page has loaded (sprites may now show a higher level). */
  onPage(cb: () => void): void {
    this.pageListeners.push(cb);
  }

  get loaded(): boolean {
    return this.json !== null;
  }

  /** Sprite key of a building at a level (0 = construction site). */
  key(t: BuildingType, lvl: number): string {
    const d = BUILDINGS[t];
    if (lvl < 1) return `site:${d.size}`;
    return `${t}:${Math.min(Math.max(1, lvl), d.maxLevel)}`;
  }

  /**
   * The sprite that stands for `key`: a level without its own picture (or
   * whose atlas page has not arrived yet) uses the highest lower one there is.
   */
  private resolve(key: string): string | null {
    if (!this.json) return null;
    const [t, lv] = key.split(':');
    for (let l = Number(lv); l >= 1; l--) {
      const k = `${t}:${l}`;
      const f = this.json.sprites[k];
      if (f && this.sources[f.p]) return k;
    }
    return null;
  }

  frame(key: string): Frame | null {
    const k = this.resolve(key);
    return k ? this.json!.sprites[k] : null;
  }

  texture(key: string): Texture {
    const k = this.resolve(key);
    if (!k) return Texture.EMPTY;
    let t = this.textures.get(k);
    if (t) return t;
    const f = this.json!.sprites[k];
    t = new Texture({ source: this.sources[f.p]!, frame: new Rectangle(f.x, f.y, f.w, f.h) });
    this.textures.set(k, t);
    return t;
  }

  /** Lot side in cells that a sprite stands for. */
  cells(key: string): number {
    const [t, a] = key.split(':');
    if (t === 'site') return Number(a);
    return BUILDINGS[t as BuildingType]?.size ?? 1;
  }

  /**
   * Show sprite `key` with the lot centre at world (wx, wy). The sprite lives
   * in the turned, squashed world: it is turned back and stretched back, and
   * scaled so the lot diamond of the picture covers the lot on the map.
   */
  apply(s: Sprite, key: string, wx: number, wy: number): void {
    const f = this.frame(key);
    if (!f || !this.json) {
      s.visible = false;
      return;
    }
    s.visible = true;
    s.texture = this.texture(key);
    s.anchor.set(f.ax / f.w, f.ay / f.h);
    const k = (this.cells(key) * CELL_M * Math.SQRT2) / f.dw;
    s.scale.set(k, k / CAMERA.tilt);
    s.rotation = -CAMERA.rotation;
    s.position.set(wx, wy);
  }

  /**
   * Named effect points of a sprite as offsets from the lot centre, in metres
   * on the screen plane (x right, y down), for layers that undo the world's
   * isometric turn and squash (smoke, progress bars).
   */
  points(key: string): Record<string, { x: number; y: number }> {
    const f = this.frame(key);
    const out: Record<string, { x: number; y: number }> = {};
    if (!f?.pt) return out;
    const k = (this.cells(key) * CELL_M * Math.SQRT2) / f.dw;
    for (const [name, [x, y]] of Object.entries(f.pt)) out[name] = { x: (x - f.ax) * k, y: (y - f.ay) * k };
    return out;
  }

  /** A picture of the building for the UI (data URL), fitted into a square. */
  thumbnail(key: string, cssPx: number): string | null {
    const f = this.frame(key);
    if (!f) return null;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const px = Math.round(cssPx * dpr);
    const c = document.createElement('canvas');
    c.width = c.height = px;
    const ctx = c.getContext('2d')!;
    const k = Math.min(px / f.w, px / f.h);
    const w = f.w * k;
    const h = f.h * k;
    ctx.drawImage(this.bitmaps[f.p]!, f.x, f.y, f.w, f.h, (px - w) / 2, (px - h) / 2, w, h);
    return c.toDataURL('image/png');
  }

  destroy(): void {
    for (const t of this.textures.values()) t.destroy(false);
    for (const s of this.sources) s?.destroy();
    for (const b of this.bitmaps) b?.close();
    this.textures.clear();
  }
}

/** One shared atlas for the whole app (the UI thumbnails use it too). */
export const models = new BuildingAtlas();

const thumbs = new Map<string, string>();
/** <img> of a building for panels; fills in once the atlas has loaded. */
export function thumbnail(t: BuildingType, lvl: number, cssPx: number): HTMLImageElement {
  const img = document.createElement('img');
  img.width = img.height = cssPx;
  img.alt = BUILDINGS[t].name;
  img.className = 't-thumb';
  const key = models.key(t, lvl);
  const fill = (): void => {
    const id = `${key}:${cssPx}`;
    let url = thumbs.get(id);
    if (!url) {
      url = models.thumbnail(key, cssPx) ?? '';
      if (url) thumbs.set(id, url);
    }
    if (url) img.src = url;
  };
  if (models.loaded) fill();
  else void models.ready.then(fill);
  return img;
}
