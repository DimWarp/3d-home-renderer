/**
 * 内建环境（IBL）预设。
 *
 * 用 `DataTexture` 纯数学生成，**不碰 canvas / document**——库的零 DOM 约束不能破。
 * 生成的是一张等距柱状图，交给 PMREMGenerator 烘成环境贴图。
 *
 * 内容与参考场景一致的四块：
 *   天空 → 地平线 → 地面 三段渐变
 *   窗：偏冷的高光椭圆（金属件上那条竖向亮边就是它反射出来的）
 *   灯：暖色小斑（让金属下半段泛暖，不是死灰）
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
};

export const ENV_PRESETS = Object.keys(PRESETS);

const hexToRgb = (hex: string): [number, number, number] => {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16) / 255,
    parseInt(h.slice(2, 4), 16) / 255,
    parseInt(h.slice(4, 6), 16) / 255,
  ];
};

/**
 * 存进 8bit 的是 **sRGB** 字节（贴图声明了 SRGBColorSpace，three 会解码回线性），
 * 而上面的颜色字符串本来就是 sRGB —— 所以这里只做 ×255，**不能再做一次 gamma**。
 * （曾经写成 pow(v, 1/2.2)：等于把 sRGB 又编码了一遍，整张环境贴图亮 60%，
 *   结果全场景均匀偏亮 11%，查了很久才定位到这一行。）
 */
const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));

export function createEnvTexture(preset = 'interior-day', width = 512): DataTexture {
  const p = PRESETS[preset] ?? PRESETS['interior-day']!;
  const height = width / 2;
  const data = new Uint8Array(width * height * 4);

  const stops = p.sky.map(([pos, color]) => ({ pos, rgb: hexToRgb(color) }));
  const spots = p.spots.map(s => ({ ...s, rgb: hexToRgb(s.color) }));

  for (let y = 0; y < height; y++) {
    const v = y / (height - 1);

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
