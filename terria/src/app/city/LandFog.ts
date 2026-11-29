/**
 * The fog around the player's land. Owned land is clear, the rest of the
 * player's region lies under a light haze (you can see what you could buy),
 * and everything beyond the region is hidden in thick drifting cloud. When
 * land is bought the haze lifts from it with a short animation.
 *
 * One quad over the world, one draw call. The shape comes from a small mask
 * texture over the region (one texel per 16 m cell, blurred), the cloud from
 * the shared noise texture.
 */
import { CanvasSource, GlProgram, Mesh, MeshGeometry, Shader, UniformGroup, type Container, type TextureSource } from 'pixi.js';
import { WORLD_SIZE } from '../../core/config.ts';
import { getBit } from '../../game/bits.ts';
import { CELL_M } from '../../game/config.ts';
import type { RegionMask } from '../../game/rules.ts';

/** Cells of fog-ramp around the region inside the mask texture. */
const PAD = 14;
const EXTENT = 4;

const vertex = /* glsl */ `
in vec2 aPosition;
in vec2 aUV;
out vec2 vPos;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

void main() {
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
  vPos = aPosition;
}
`;

const fragment = /* glsl */ `
in vec2 vPos;
out vec4 finalColor;

uniform sampler2D uMask;
uniform sampler2D uNoise;
uniform vec4 uRect;   // mask rectangle in world units: x0, y0, w, h
uniform vec4 uFogP;   // x: time, y: outside opacity, z: haze opacity, w: unused

void main() {
  vec2 w = vPos * ${WORLD_SIZE.toFixed(1)};
  vec2 uv = (w - uRect.xy) / uRect.zw;
  float m = 0.0;
  if (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) m = texture(uMask, uv).r;
  float t = uFogP.x;
  float n1 = texture(uNoise, w / 1400.0 + t * vec2(0.0035, 0.0018)).r;
  float n2 = texture(uNoise, w / 420.0 + t * vec2(-0.006, 0.004)).g;
  float n3 = texture(uNoise, w / 130.0 + t * vec2(0.01, -0.007)).b;
  float n = n1 * 0.55 + n2 * 0.3 + n3 * 0.15;
  // m: 1 = owned, ~0.5 = the rest of the region, 0 = beyond
  float region = smoothstep(0.12, 0.42, m + (n - 0.5) * 0.28);
  float clear = smoothstep(0.66, 0.96, m + (n - 0.5) * 0.16);
  float a = mix(uFogP.y, uFogP.z * (0.75 + n2 * 0.5), region);
  a *= 1.0 - clear;
  // soft cloud: bright tops, bluish shadows
  vec3 lo = vec3(0.70, 0.76, 0.78);
  vec3 hi = vec3(0.97, 0.975, 0.96);
  vec3 col = mix(lo, hi, clamp(n * 1.25 - 0.1 + n3 * 0.15, 0.0, 1.0));
  finalColor = vec4(col * a, a);
}
`;

export class LandFog {
  readonly mesh: Mesh<MeshGeometry, Shader>;
  private readonly uniforms: Float32Array;
  private readonly fogGroup: UniformGroup;
  private readonly rectGroup: UniformGroup;
  private readonly rect: Float32Array;
  private canvas = document.createElement('canvas');
  private source: CanvasSource;
  private mask: RegionMask | null = null;
  /** raw values per padded cell: 0 beyond, 0.5 region, 1 owned */
  private raw = new Float32Array(0);
  private from = new Float32Array(0);
  private to = new Float32Array(0);
  private animStart = 0;
  private animating = false;
  private readonly onChange: () => void;

  constructor(parent: Container, noise: TextureSource, onChange: () => void) {
    this.onChange = onChange;
    this.canvas.width = this.canvas.height = 4;
    this.source = new CanvasSource({ resource: this.canvas, scaleMode: 'linear' });
    this.uniforms = new Float32Array([0, 0.9, 0.38, 0]);
    this.rect = new Float32Array([0, 0, 1, 1]);
    this.fogGroup = new UniformGroup({ uFogP: { value: this.uniforms, type: 'vec4<f32>' } });
    this.rectGroup = new UniformGroup({ uRect: { value: this.rect, type: 'vec4<f32>' } });
    const lo = -EXTENT;
    const hi = 1 + EXTENT;
    const geometry = new MeshGeometry({
      positions: new Float32Array([lo, lo, hi, lo, hi, hi, lo, hi]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    });
    const shader = new Shader({
      glProgram: new GlProgram({ vertex, fragment, name: 'terria-landfog', preferredFragmentPrecision: 'highp' }),
      resources: { uMask: this.source, uNoise: noise, fogP: this.fogGroup, rectP: this.rectGroup },
    });
    this.mesh = new Mesh({ geometry, shader });
    this.mesh.label = 'land-fog';
    this.mesh.eventMode = 'none';
    this.mesh.scale.set(WORLD_SIZE);
    this.mesh.visible = false;
    parent.addChild(this.mesh);
  }

  /** Lay the fog for this region and owned land; newly owned cells clear with an animation. */
  set(m: RegionMask, owned: Uint8Array, animate: boolean): void {
    const W = m.w + PAD * 2;
    const H = m.h + PAD * 2;
    const fresh = this.mask !== m || this.raw.length !== W * H;
    const next = new Float32Array(W * H);
    for (let y = 0; y < m.h; y++)
      for (let x = 0; x < m.w; x++) {
        const i = y * m.w + x;
        if (!getBit(m.build, i)) continue;
        next[(y + PAD) * W + x + PAD] = getBit(owned, i) ? 1 : 0.5;
      }
    if (fresh) {
      this.mask = m;
      this.canvas.width = W;
      this.canvas.height = H;
      this.rect.set([(m.x0 - PAD) * CELL_M, (m.y0 - PAD) * CELL_M, W * CELL_M, H * CELL_M]);
      this.rectGroup.update();
      this.raw = next;
      this.paint(next);
    } else if (animate) {
      this.from = this.raw.slice();
      this.to = next;
      this.raw = next;
      this.animStart = performance.now();
      this.animating = true;
    } else {
      this.raw = next;
      this.paint(next);
    }
    this.mesh.visible = true;
  }

  /** Thickness of the fog beyond the region (the world view keeps it lighter so the continent reads). */
  setOutside(opacity: number): void {
    this.uniforms[1] = opacity;
    this.fogGroup.update();
  }

  /** Per frame: drift, and the lifting animation. Returns true while something moves. */
  update(timeSec: number): boolean {
    if (!this.mesh.visible) return false;
    this.uniforms[0] = timeSec % 2000;
    this.fogGroup.update();
    if (!this.animating) return false;
    const k = Math.min(1, (performance.now() - this.animStart) / 1100);
    const e = 1 - (1 - k) * (1 - k);
    const v = new Float32Array(this.to.length);
    for (let i = 0; i < v.length; i++) v[i] = this.from[i] + (this.to[i] - this.from[i]) * e;
    this.paint(v);
    if (k >= 1) this.animating = false;
    return true;
  }

  get busy(): boolean {
    return this.animating;
  }

  private paint(v: Float32Array): void {
    const W = this.canvas.width;
    const H = this.canvas.height;
    // two box blurs: soft edges a cell or two wide, small lakes inside the region half-filled
    const a = blur(blur(v, W, H, 2), W, H, 1);
    const ctx = this.canvas.getContext('2d')!;
    const img = ctx.createImageData(W, H);
    for (let i = 0; i < a.length; i++) {
      const g = Math.max(0, Math.min(255, Math.round(a[i] * 255)));
      img.data[i * 4] = g;
      img.data[i * 4 + 1] = g;
      img.data[i * 4 + 2] = g;
      img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    this.source.resize(W, H);
    this.source.update();
    this.onChange();
  }

  destroy(): void {
    this.mesh.destroy();
    this.source.destroy();
  }
}

function blur(src: Float32Array, W: number, H: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const n = 2 * r + 1;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += src[y * W + Math.min(W - 1, Math.max(0, x + k))];
      tmp[y * W + x] = s / n;
    }
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += tmp[Math.min(H - 1, Math.max(0, y + k)) * W + x];
      out[y * W + x] = s / n;
    }
  return out;
}
