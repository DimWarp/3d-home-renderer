/**
 * 成像参数：色调映射 / 曝光 / 背景 / 环境图 / 环境强度与旋转。
 *
 * 这一块全部是 **uniform 级**：改它不重建 composer、不重编译材质（色调映射会换
 * OutputPass 的一个 define，那是单独一趟、只编译一次），可以每帧跟着滑杆调。
 *
 * 三条设计约束（来由见 docs/render-params.md）：
 * 1. **曝光只有一份** —— 写 `renderer.toneMappingExposure`；调色 pass 里的曝光恒为 1。
 * 2. **天空与环境图各管各的** —— 库不做"换天空自动换环境图"的隐式联动：
 *    那要求库记住"调用者有没有显式设过环境图"，是跨调用的隐式状态。
 * 3. **不加载图片** —— 零 DOM 约束。库只收已经加载好的 `Texture`，也不负责释放它。
 * 4. **背景不跟随环境图** —— 不提供"窗外自动等于照亮屋里那张图"的填法：
 *    那个联动省下的两行代码，换来一个必须记住"当前是不是跟随"的隐式状态。
 */
import {
  ACESFilmicToneMapping, AgXToneMapping, CineonToneMapping, LinearToneMapping,
  NeutralToneMapping, NoToneMapping, ReinhardToneMapping, type Color, type Texture,
} from 'three';
import type { Warning } from '../ir/normalize.js';
import { ENV_PRESETS } from '../env/preset.js';

/**
 * 色调映射曲线。
 *
 * 前六条是 three 的内置实现（系数写死在它的 shader 里，只能选不能调）；
 * `custom` 走本库自己的那一趟，六个数随便改 —— 出厂值就是 ACES 的拟合系数，
 * 所以"选 custom 但不动数"和"选 aces"是同一张图。
 */
export type ToneMappingMode = 'aces' | 'agx' | 'neutral' | 'linear' | 'cineon' | 'reinhard' | 'custom';

/** 名字 → three 常量。多给两条（cineon / reinhard）几乎零成本，用不上的可以忽略 */
export const TONE_MAPPINGS: Record<ToneMappingMode, number> = {
  aces: ACESFilmicToneMapping,
  agx: AgXToneMapping,
  neutral: NeutralToneMapping,
  linear: LinearToneMapping,
  cineon: CineonToneMapping,
  reinhard: ReinhardToneMapping,
  /* custom 不是 three 的曲线：由库自己的 pass 处理，所以这里让 OutputPass 什么都不做
     （否则会把已经映射过的颜色再映射一遍）。 */
  custom: NoToneMapping,
};

export const TONE_MAPPING_MODES = Object.keys(TONE_MAPPINGS) as ToneMappingMode[];

/**
 * 每条曲线"具体是什么"的说明。**只读展示用**：内置曲线的系数写死在 three 的 shader
 * 里，库没法改，但用户有权知道自己在选什么。
 *
 * `curve` 用本库那条曲线的系数写法给出**等价的六个系数**（能等价表达的才给）；
 * 等价不了的（neutral / agx 是多段曲线）只给 note，不硬凑。
 */
export interface ToneCurveInfo {
  label: string;
  /** (A·x²+B·x+C)/(D·x²+E·x+F)；没有这组系数的曲线不给 */
  curve?: { a: number; b: number; c: number; d: number; e: number; f: number };
  note: string;
}

export const TONE_CURVES: Record<ToneMappingMode, ToneCurveInfo> = {
  aces: {
    label: 'ACES',
    curve: { a: 1, b: 0.0245786, c: -0.000090537, d: 0.983729, e: 0.4329510, f: 0.238081 },
    note: '三次矩阵变换（sRGB→AP1→sRGB）+ ÷0.6 曝光缩放 + 这条拟合曲线。'
      + '这六个数就是 custom 的出厂值 —— 选 custom 不动数，出来和 ACES 一个样',
  },
  custom: {
    label: '自定义',
    curve: { a: 1, b: 0.0245786, c: -0.000090537, d: 0.983729, e: 0.4329510, f: 0.238081 },
    note: '同 ACES 的骨架，但 A~F 随便改。出厂值 = ACES 的拟合系数',
  },
  agx: {
    label: 'AgX',
    note: '多段曲线：先做 3×3 矩阵换空间，再走一条 S 型多项式 + 饱和度压缩。'
      + '没有一组"系数"能概括它，所以只给选择、不给滑杆',
  },
  neutral: {
    label: 'Neutral',
    note: '分段曲线：暗部先做 0.8 起点压缩、峰值超过 0.8 再压缩并降饱和。'
      + '同样没有单组系数可调',
  },
  linear: {
    label: 'Linear',
    curve: { a: 0, b: 1, c: 0, d: 0, e: 0, f: 1 },
    note: '直接输出曝光后的值，超过 1 一律削平 —— 高光会"炸成一片白"，一般只用来排查',
  },
  cineon: {
    label: 'Cineon',
    curve: { a: 6.2, b: 0.5, c: 0, d: 6.2, e: 1.7, f: 0.06 },
    note: '老胶片曲线：(6.2x²+0.5x)/(6.2x²+1.7x+0.06)，另做 −0.004 黑位抬升和 γ2.2',
  },
  reinhard: {
    label: 'Reinhard',
    curve: { a: 0, b: 1, c: 0, d: 0, e: 1, f: 1 },
    note: 'x/(1+x)：高光永不削平但整体偏灰，是"最安全也最没性格"的一条',
  },
};

/**
 * 程序化天空：一张等距柱状图，**不是**屏幕空间渐变。
 *
 * 为什么必须是球面：屏幕空间渐变固定在屏幕上，原地站着还行，一转身看窗外
 * 颜色不变，立刻假。贴成球以后抬头是天顶色、平视是地平线色，转身也一致。
 */
export interface SkySpec {
  /** 天顶色，`#rrggbb` */
  zenith: string;
  /** 地平线色 */
  horizon: string;
  /**
   * 地平线渐变带宽：0 = 一条硬线（晴空），1 = 几乎整个天空都在过渡（阴天）。
   * 天气不是新机制，就是这个数 + 两个颜色取另一种值。
   */
  band?: number;
  /** 地平线以下的颜色，缺省 = horizon × 0.32（够暗，不会顶掉画面主体） */
  ground?: string;
}

/** 背景的三种填法：纯色 / 贴图 / 程序化天空 */
export type BackgroundSpec = string | Texture | SkySpec;

export interface ImagingParams {
  /**
   * 色调映射曲线。名字只描述曲线本身，**不是风格**：
   * `aces` 最通用、`agx` 更保饱和、`neutral` 最接近所见即所得。
   * 风格（清透 / 胶片…）是调用者把这些字段组合出来的，库不内置。
   */
  toneMapping: ToneMappingMode;
  /**
   * 曝光，写 `renderer.toneMappingExposure`。**全库唯一的一份**：
   * 历史上调色 pass 里还乘了一个 0.93，等于同一件事有两个旋钮、其中一个不可见。
   * 现在 0.93 折进这个默认值，画面与之前逐像素一致。
   */
  exposure: number;
  /** 没东西画的地方显示什么。见 BackgroundSpec */
  background: BackgroundSpec;
  /** 背景图的亮度（仅图类背景生效） */
  backgroundIntensity: number;
  /** 背景图的虚化（仅图类背景生效）。>0 会让 three 为背景单独烘一张 PMREM */
  backgroundBlurriness: number;
  /**
   * 环境图（IBL）：预设名，或调用者已加载好的等距柱状贴图。
   * 它属于"照亮这个房间的光"，持久化时归**场景内容**，不归观看设置。
   */
  environment: string | Texture;
  /** 环境强度（0 = 只剩灯） */
  environmentIntensity: number;
  /** 环境图绕竖直轴旋转（弧度）。只绕竖直轴：转别的轴会把地平线转歪 */
  environmentRotation: number;
}

export const DEFAULT_IMAGING: ImagingParams = {
  toneMapping: 'aces',
  /* = 旧 env.exposure 默认 1 × 旧调色 pass 的 0.93。合成一份，画面不变 */
  exposure: 0.93,
  background: '#000000',
  backgroundIntensity: 1,
  backgroundBlurriness: 0,
  environment: 'interior-day',
  environmentIntensity: 1,
  environmentRotation: 0,
};

/** 数值项的范围。`describe()` 直接引用，不另写一份 */
export const IMAGING_RANGES: Record<'exposure' | 'backgroundIntensity' | 'backgroundBlurriness' | 'environmentIntensity', [number, number]> = {
  exposure: [0, 8],
  backgroundIntensity: [0, 4],
  backgroundBlurriness: [0, 1],
  environmentIntensity: [0, 8],
};

export type ImagingPatch = Partial<ImagingParams>;

/** 背景的三种填法的名字，给 describe / 报错用 */
export const BACKGROUND_KINDS = ['color', 'texture', 'sky'] as const;
export type BackgroundKind = typeof BACKGROUND_KINDS[number];

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const isHex = (v: unknown): v is string => typeof v === 'string' && HEX.test(v);
export const isTexture = (v: unknown): v is Texture =>
  typeof v === 'object' && v !== null && (v as Texture).isTexture === true;

/** 这是个什么背景。判不出来返回 null（调用者看到 null 说明值非法） */
export function backgroundKind(bg: unknown): BackgroundKind | null {
  if (typeof bg === 'string') return isHex(bg) ? 'color' : null;
  if (isTexture(bg)) return 'texture';
  if (typeof bg === 'object' && bg !== null
    && typeof (bg as SkySpec).zenith === 'string' && typeof (bg as SkySpec).horizon === 'string') {
    return 'sky';
  }
  return null;
}

/** 天空的四个颜色/数值解出来（ground 缺省按 horizon × 0.6 算） */
export function resolveSky(sky: SkySpec): { zenith: string; horizon: string; ground: string; band: number } {
  return {
    zenith: sky.zenith,
    horizon: sky.horizon,
    /* 缺省地面色压到三成：俯视看房间时背景露出来的就是这一块，
     给得亮就变成"房间浮在灰板子上" */
  ground: sky.ground ?? dimHex(sky.horizon, 0.32),
    band: Math.min(1, Math.max(0, sky.band ?? 0.35)),
  };
}

/** `#rrggbb` 乘一个系数，用来算缺省的地平线以下颜色 */
export function dimHex(hex: string, k: number): string {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = (i: number) => Math.round(parseInt(full.slice(i, i + 2), 16) * k);
  const two = (v: number) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0');
  return `#${two(n(0))}${two(n(2))}${two(n(4))}`;
}

/**
 * 建议搭配：哪一刻的天空配哪张环境图、强度给多少。
 *
 * **只是数据**，库不据它做任何决定（不联动）。调用者可以照抄，也可以整套不用。
 * "几点钟对应哪一行"是业务语义，归调用者。
 */
export interface RenderPreset {
  /** 这一刻的名字，调用者自己起也行，这张表里的只是建议 */
  label: string;
  background: SkySpec;
  environment: string;
  environmentIntensity: number;
}

export const RENDER_PRESETS: Record<string, RenderPreset> = {
  noon: {
    label: '正午',
    background: { zenith: '#4a7fc1', horizon: '#c9d9ea', band: 0.25 },
    environment: 'interior-day',
    environmentIntensity: 1,
  },
  dusk: {
    label: '黄昏',
    background: { zenith: '#2b3f6b', horizon: '#e08a4a', band: 0.45 },
    environment: 'interior-day',
    environmentIntensity: 0.55,
  },
  night: {
    label: '深夜',
    background: { zenith: '#050a18', horizon: '#0d1730', band: 0.6 },
    environment: 'interior-night',
    environmentIntensity: 0.15,
  },
  overcast: {
    label: '阴天',
    background: { zenith: '#8e99a6', horizon: '#a8b0b8', band: 0.9 },
    environment: 'interior-day',
    environmentIntensity: 0.8,
  },
};

type WarnFn = (w: Warning) => void;

const push = (warn: WarnFn, code: string, path: string, message: string): void =>
  warn({ code, path, message });

const KNOWN = new Set<string>(Object.keys(DEFAULT_IMAGING));

/**
 * 应用一批成像参数。不抛异常：坏值只告警，对应字段一个都不动。
 * 返回值是本批产生的 warning（同时透传给调用者的收集器）。
 */
export function applyImaging(state: ImagingParams, patch: ImagingPatch, warn: WarnFn): Warning[] {
  const out: Warning[] = [];
  const emit: WarnFn = (w) => { out.push(w); warn(w); };
  if (!patch || typeof patch !== 'object') return out;

  for (const key of Object.keys(patch)) {
    if (KNOWN.has(key)) continue;
    push(emit, 'IMAGING_UNKNOWN_KEY', `setRender.${key}`,
      `成像参数里没有 ${key}（有：${[...KNOWN].join(' / ')}）`);
  }

  const num = (
    key: keyof typeof IMAGING_RANGES,
    label: string,
  ): void => {
    const v = patch[key];
    if (v === undefined) return;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      push(emit, 'IMAGING_BAD_VALUE', `setRender.${key}`, `${label}要数字，收到 ${String(v)}，已忽略`);
      return;
    }
    const [lo, hi] = IMAGING_RANGES[key];
    if (v < lo || v > hi) {
      push(emit, 'IMAGING_CLAMPED', `setRender.${key}`,
        `${label}超出范围 ${lo}~${hi}：${v} → ${Math.min(hi, Math.max(lo, v))}`);
      state[key] = Math.min(hi, Math.max(lo, v));
      return;
    }
    state[key] = v;
  };

  num('exposure', '曝光');
  num('backgroundIntensity', '背景亮度');
  num('backgroundBlurriness', '背景虚化');
  num('environmentIntensity', '环境强度');

  if (patch.environmentRotation !== undefined) {
    const v = patch.environmentRotation;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      push(emit, 'IMAGING_BAD_VALUE', 'setRender.environmentRotation', 'environmentRotation 要数字（弧度）');
    } else {
      state.environmentRotation = v;
    }
  }

  if (patch.toneMapping !== undefined) {
    const v = patch.toneMapping;
    if (typeof v !== 'string' || !(v in TONE_MAPPINGS)) {
      push(emit, 'IMAGING_BAD_VALUE', 'setRender.toneMapping',
        `toneMapping 不认识 ${String(v)}（有：${TONE_MAPPING_MODES.join(' / ')}）`);
    } else {
      state.toneMapping = v as ToneMappingMode;
    }
  }

  if (patch.environment !== undefined) {
    const v = patch.environment;
    if (isTexture(v)) {
      state.environment = v;
    } else if (typeof v === 'string' && ENV_PRESETS.includes(v)) {
      state.environment = v;
    } else {
      push(emit, 'IMAGING_BAD_VALUE', 'setRender.environment',
        `environment 要预设名（${ENV_PRESETS.join(' / ')}）或已加载的等距柱状贴图，收到 ${String(v)}`);
    }
  }

  if (patch.background !== undefined) {
    const bg = patch.background;
    const kind = backgroundKind(bg);
    if (kind === null) {
      push(emit, 'IMAGING_BAD_VALUE', 'setRender.background',
        'background 要 #rrggbb / 已加载的贴图 / { zenith, horizon, band?, ground? }'
        + `，收到 ${JSON.stringify(bg)}`);
    } else if (kind === 'sky') {
      const sky = bg as SkySpec;
      if (!isHex(sky.zenith) || !isHex(sky.horizon) || (sky.ground !== undefined && !isHex(sky.ground))) {
        push(emit, 'IMAGING_BAD_VALUE', 'setRender.background', '天空的 zenith / horizon / ground 要 #rrggbb');
      } else if (sky.band !== undefined && (typeof sky.band !== 'number' || !Number.isFinite(sky.band))) {
        push(emit, 'IMAGING_BAD_VALUE', 'setRender.background', '天空的 band 要数字（0~1）');
      } else {
        state.background = { ...sky };
      }
    } else {
      state.background = bg;
    }
  }

  return out;
}

/** 写进 three 需要的那几个字段（窄到只依赖这些，node 里能用假对象测） */
export interface ImagingTarget {
  renderer: {
    toneMapping: number;
    toneMappingExposure: number;
    setClearColor(color: Color, alpha: number): void;
  };
  scene: {
    background: unknown;
    backgroundIntensity: number;
    backgroundBlurriness: number;
    environmentIntensity: number;
    environmentRotation: { set(x: number, y: number, z: number): void; order: string };
    backgroundRotation: { set(x: number, y: number, z: number): void; order: string };
  };
}

/**
 * 世界 Z-up → 等距柱状贴图 Y-up 的补偿角。
 *
 * three 的环境图 / 天空是等距柱状图，采样写死 `v = asin(dir.y)/π + 0.5` —— 贴图空间
 * 的天顶在 **+Y**。库的世界天顶在 +Z，所以必须给 `scene.environmentRotation` /
 * `scene.backgroundRotation` 一个把 (0,0,1) 转到 (0,1,0) 的旋转，否则窗外是倒的、
 * 金属上反射的那扇窗也是倒的。
 *
 * three 内部把它做成 `uniform = transpose(makeRotationFromEuler(E))`（见
 * WebGLMaterials / WebGLBackground），所以 `E` 是"贴图空间 → 世界"的旋转：
 * `E = (π/2, 0, θ)`、order `'ZYX'` 时 `R(E) = Rz(θ)·Rx(π/2)`，转置后正好是
 * `Rx(−π/2)·Rz(−θ)`：先把世界方向绕竖直轴反向转 θ（等价于环境图正转 θ），
 * 再把 +Z 压成 +Y。**order 必须是 'ZYX'** —— 默认的 'XYZ' 复合出来的不是这个矩阵。
 * `test/imaging.mjs` 用 three 的真实矩阵钉住了这条。
 */
export const ENV_UP_COMPENSATION = Math.PI / 2;

/**
 * 写进 three。
 *
 * `bgTexture` 是已经解析好的背景贴图（程序化天空或调用者传的图 / 环境源图）；
 * 传 null 表示背景是纯色，走 clearColor。谁生成谁释放 —— 这里不碰生命周期。
 */
export function writeImaging(
  state: Readonly<ImagingParams>,
  target: ImagingTarget,
  bgTexture: Texture | null,
  scratch: Color,
): void {
  target.renderer.toneMapping = TONE_MAPPINGS[state.toneMapping];
  target.renderer.toneMappingExposure = state.exposure;

  target.scene.environmentIntensity = state.environmentIntensity;
  /* 先定 order 再 set：`Euler.set` 不改 order，而补偿角依赖 'ZYX' 的复合次序 */
  target.scene.environmentRotation.order = 'ZYX';
  target.scene.environmentRotation.set(ENV_UP_COMPENSATION, 0, state.environmentRotation);
  target.scene.backgroundRotation.order = 'ZYX';
  target.scene.backgroundRotation.set(ENV_UP_COMPENSATION, 0, state.environmentRotation);

  if (bgTexture) {
    target.scene.background = bgTexture;
  } else {
    target.scene.background = null;
    const color = backgroundKind(state.background) === 'color'
      ? (state.background as string) : '#000000';
    target.renderer.setClearColor(scratch.set(color), 1);
  }
  target.scene.backgroundIntensity = state.backgroundIntensity;
  target.scene.backgroundBlurriness = state.backgroundBlurriness;
}
