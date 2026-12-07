/**
 * 内建环境（IBL）预设 + 程序化天空。
 *
 * 两者都是 `DataTexture` 纯数学生成，**不碰 canvas / document**——库的零 DOM 约束不能破。
 * 生成的是一张等距柱状图：
 * - 环境图再交给 PMREMGenerator 烘成环境贴图（照明用，**要烘**）；
 * - 天空直接当背景（显示用，**不烘**）。所以天空可以随时刻随便重算，环境图不行。
 *
 * `interior-day` 的内容与参考场景一致的四块：
 *   天空 → 地平线 → 地面 三段渐变
 *   窗：偏冷的高光椭圆（金属件上那条竖向亮边就是它反射出来的）
 *   灯：暖色小斑（让金属下半段泛暖，不是死灰）
 *
 * `interior-night` **没有亮斑**：夜里环境强度本来就低，那两个亮斑会在金属上
 * 反射成两个说不清来源的大光斑。夜里该由月亮主光和室内灯说话。
 */
import { DataTexture, EquirectangularReflectionMapping, SRGBColorSpace } from 'three';

export interface EnvPreset {
  /** 垂直渐变：位置 0~1（上→下）与颜色 */
  sky: [number, string][];
  /** 附加的高光斑：位置为 uv（0~1）、半径按宽度比例、颜色、y 方向压扁 */
  spots: { u: number; v: number; r: number; squash: number; color: string; strength: number }[];
}

const PRESETS: Record<string, EnvPreset> = {
  'interior-day': {
    sky: [
      [0.0, '#8ea6c8'],
      [0.4, '#5d5a56'],
      [0.52, '#6d5645'],
      [1.0, '#2c1e16'],
    ],
    spots: [
      { u: 0.5, v: 0.4, r: 0.17, squash: 0.6, color: '#e8f4ff', strength: 1 },
      { u: 0.74, v: 0.58, r: 0.075, squash: 1, color: '#ffc684', strength: 0.85 },
    ],
  },
  'interior-night': {
    sky: [
      [0.0, '#0a1428'],
      [0.42, '#141f36'],
      [0.5, '#1b2a45'],
      [0.54, '#0f1522'],
      [1.0, '#080a0e'],
    ],
    spots: [],
  },
};

export const ENV_PRESETS = Object.keys(PRESETS);

const hexToRgb = (hex: string): [number, number, number] => {
  const h = hex.replace('#', '');
  const s = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [
    parseInt(s.slice(0, 2), 16) / 255,
    parseInt(s.slice(2, 4), 16) / 255,
    parseInt(s.slice(4, 6), 16) / 255,
  ];
};

/**
 * 存进 8bit 的是 **sRGB** 字节（贴图声明了 SRGBColorSpace，three 会解码回线性），
 * 而上面的颜色字符串本来就是 sRGB —— 所以这里只做 ×255，**不能再做一次 gamma**。
 * （曾经写成 pow(v, 1/2.2)：等于把 sRGB 又编码了一遍，整张环境贴图亮 60%，
 *   结果全场景均匀偏亮 11%，查了很久才定位到这一行。）
 */
const toByte = (v: number): number => Math.max(0, Math.min(255, Math.round(v * 255)));

/**
 * 画一张等距柱状图。两处共用（环境预设与程序化天空），所以放在这里。
 *
 * 512×256 是 13 万像素，填一遍约 1–2ms。只在参数变化时调，不是每帧。
 */
function paintEquirect(
  stopsIn: [number, string][],
  spotsIn: EnvPreset['spots'],
  width: number,
  /**
   * 上下翻转。
   *
   * 为什么要这个开关：`DataTexture` 的第 0 行对应纹理坐标 v=0，而 three 的等距柱状
   * 采样把 v=0 解释成"朝下"（`asin(dir.y)/PI + 0.5`）。所以"从第一行往下画"出来的图，
   * 天顶会显示在脚底下 —— 远景是渐变色时不明显，一旦是"上蓝下灰"的天空就是
   * 一眼能看出的倒置。
   *
   * 环境图（IBL）**不翻**：它的观感是照着参考场景对过的，翻了整间屋子的反射方向就变了。
   * 天空**要翻**：它直接显示在屏幕上，方向必须和眼睛一致。
   */
  flip = false,
): DataTexture {
  const height = width / 2;
  const data = new Uint8Array(width * height * 4);

  const stops = stopsIn.map(([pos, color]) => ({ pos, rgb: hexToRgb(color) }));
  const spots = spotsIn.map((s) => ({ ...s, rgb: hexToRgb(s.color) }));

  for (let y = 0; y < height; y++) {
    const v = flip ? 1 - y / (height - 1) : y / (height - 1);

    // 垂直渐变
    let rgb: [number, number, number] = stops[stops.length - 1]!.rgb;
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i]!, b = stops[i + 1]!;
      if (v >= a.pos && v <= b.pos) {
        const t = (v - a.pos) / Math.max(1e-6, b.pos - a.pos);
        rgb = [
          a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t,
          a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t,
          a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t,
        ];
        break;
      }
    }

    for (let x = 0; x < width; x++) {
      const u = x / (width - 1);
      let r = rgb[0], g = rgb[1], b = rgb[2];

      for (const s of spots) {
        const du = (u - s.u) / s.r;
        const dv = (v - s.v) / (s.r * s.squash);
        const d = Math.hypot(du, dv);
        if (d >= 1) continue;
        /* 与 canvas 的径向渐变一致：alpha 在 0~0.4 半径内从 1 线性降到 0.6，
           之后线性降到 0。用 (1-d)^1.6 那种衰减会让亮斑实际覆盖面积大一圈。 */
        const a = (d <= 0.4 ? 1 + (0.6 - 1) * (d / 0.4) : 0.6 * (1 - (d - 0.4) / 0.6)) * s.strength;
        r += (s.rgb[0] - r) * a;
        g += (s.rgb[1] - g) * a;
        b += (s.rgb[2] - b) * a;
      }

      const i = (y * width + x) * 4;
      data[i] = toByte(r);
      data[i + 1] = toByte(g);
      data[i + 2] = toByte(b);
      data[i + 3] = 255;
    }
  }

  const tex = new DataTexture(data, width, height);
  tex.mapping = EquirectangularReflectionMapping;
  tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function createEnvTexture(preset = 'interior-day', width = 512): DataTexture {
  const p = PRESETS[preset] ?? PRESETS['interior-day']!;
  return paintEquirect(p.sky, p.spots, width);
}

/** 程序化天空解出来的四样东西（调用者给的是 `SkySpec`，缺省已在这里补齐） */
export interface SkyColors {
  zenith: string;
  horizon: string;
  ground: string;
  band: number;
}

/** `#rrggbb` 改亮度，用 0~1 的比例（0.3 = 压到三成） */
const scaleHex = (hex: string, k: number): string => {
  const [r, g, b] = hexToRgb(hex);
  const to = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255 * k)))
    .toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
};

/** 两个颜色之间插值，t 走 smoothstep —— 直线插值会让渐变看起来是一条一条的 */
const mixHex = (a: string, b: string, t: number): string => {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const k = t * t * (3 - 2 * t);
  const to = (i: number) => Math.max(0, Math.min(255, Math.round(
    (ca[i]! + (cb[i]! - ca[i]!) * k) * 255,
  ))).toString(16).padStart(2, '0');
  return `#${to(0)}${to(1)}${to(2)}`;
};

/**
 * 只从 (a, b) 之间铺一条**缓入缓出**的色带：paintEquirect 是线性插值，
 * 只给首尾两个停靠点的话渐变会像几条并排的色带。这里插 4 段模拟 smoothstep。
 */
function easedStops(a: string, b: string, from: number, to: number, out: [number, string][]): void {
  for (let i = 1; i <= 4; i++) {
    const t = i / 4;
    out.push([from + (to - from) * t, mixHex(a, b, t)]);
  }
}

/**
 * 程序化天空：天顶色 → 地平线色 → 地面色。
 *
 * `band` 是**渐变带占上半球的比例**：0 = 到地平线才突变（晴空），
 * 1 = 从正上方就开始过渡（阴天）。天顶在地平线以上的 `1-band` 那一段保持纯色，
 * 这正是"白天就做到纯色天、然后地平线有渐变"的做法。
 *
 * 三个边界是调过的，别改回去：
 * 1. **天顶→地平线用 4 段缓入缓出**（不是直线）：直线插值一眼能看出色带。
 * 2. **地平线→地面跨 16% 高度**，同样缓入缓出。太窄会在画面中间横一条硬边 ——
 *    俯视看房间时那条线正好从房间背后穿过去，非常显眼。
 * 3. **再往下继续变暗**（最底 = 地面色 × 0.7）：俯视时看到的就是这一块，
 *    一片平的亮灰会让房间像浮在一块灰板子上。
 */
export function createSkyTexture(c: SkyColors, width = 512): DataTexture {
  const band = Math.min(1, Math.max(0, c.band));
  /* 渐变至少留 2% 高度，否则 band=0 时几个停靠点会挤在 0.5 上 */
  const start = Math.min(0.48, Math.max(0, 0.5 * (1 - band)));
  const groundAt = 0.66;
  const deep = scaleHex(c.ground, 0.7);

  const stops: [number, string][] = [[0, c.zenith], [start, c.zenith]];
  easedStops(c.zenith, c.horizon, start, 0.5, stops);
  easedStops(c.horizon, c.ground, 0.5, groundAt, stops);
  stops.push([groundAt, c.ground]);
  easedStops(c.ground, deep, groundAt, 1, stops);
  stops.pop();                       // 最后一个点落在 v=1 之后，换成精确的 1
  stops.push([1, deep]);

  return paintEquirect(stops, [], width, true);
}

