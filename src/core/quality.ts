/**
 * 画质参数集（`setQuality`）。
 *
 * 刻意**不是** `'high' | 'low'` 这种枚举：不同低端设备的瓶颈不一样（有的怕填充率，
 * 有的怕顶点，有的怕后期 pass），任何一档枚举总有一头不合适。这里暴露的是
 * "能省什么、省到多少"，由调用者按自己的实测决定，库不自动降档。
 *
 * 参数分两半，处理方式完全不同：
 *
 * - **管线那一半**（`aoScale` / `aoStrength` / `fogScale` / `bloom` / `msaa` …）走
 *   `setPipeline` 的老路：uniform 级的即时生效，开关/缓冲尺寸的会重建 composer。
 *   它们不在这里重复定义 —— 两套默认值一定会漂移。
 * - **这一半**（`dprCap` / `shadow*`）不碰 composer，改的是渲染器像素比与灯/物件的
 *   投影预算。代价是"下一次阴影更新"，不是"重建整条 pass 链"。
 */
import type { Warning } from '../ir/normalize.js';
import {
  PIPELINE_MIXED_KEYS, PIPELINE_TOPOLOGY_KEYS, PIPELINE_UNIFORM_KEYS,
  type PipelineParams,
} from '../pipeline/createPipeline.js';

export interface QualityParams {
  /**
   * 设备像素比上限。0 = 不设限（用 `window.devicePixelRatio`）。
   *
   * 高分屏上 `dpr` 是填充率的第一杀手：2 → 4 倍像素。家装场景的 AO/雾/辉光都是
   * 全屏 pass，降 dpr 的收益比降 AO 缓冲比例大得多。
   */
  dprCap: number;
  /**
   * 投影贴图边长。**方向光用这个值（升也生效），聚光只做上限**（`min(1024, 这个值)`）。
   *
   * 为什么分开：方向光的影子铺满整个场景，分辨率直接决定影子边缘精度；聚光照亮范围小，
   * 抬到 4096 是纯浪费。早先写成"一律取 min(基准, 这个值)"，结果太阳基准就是 2048，
   * 调 4096 完全不生效 —— 面板给了选项却没反应，比不给还糟。
   *
   * 收益边界：2048 → 4096 只改影子边缘一个像素内的过渡（实测 0.165% 像素有可见变化），
   * 代价是 4 倍显存（2048² 约 16MB、4096² 约 64MB）。大户型（阴影相机覆盖 > 25m）才划得来。
   */
  shadowSize: number;
  /** 超过这个距离（米）的物件不投影。0 = 不限。 */
  shadowDistance: number;
  /** 低于这个高度（米）的物件不投影（小摆件的影子看不见，却要跑顶点）。 */
  castShadowMinHeight: number;
  /**
   * 最多几盏灯投影（硬预算，上限 2）。每盏投影灯 = 一趟全场景 pass。
   *
   * 默认 2 而不是 1：参考场景是 sun + spot 各一盏，室内主光就是那盏 spot，
   * 默认 1 会直接把主光的影子摘掉 —— 那是改变画面，不是降档。
   */
  shadowLights: number;
  /**
   * 阴影更新频率（Hz）。0 = 每帧。
   *
   * 拖动/动画期间阴影不必跟着每一帧重算：影子本来就软，慢半拍肉眼几乎看不出，
   * 成本直接降到 `hz / 帧率`。
   */
  shadowUpdateHz: number;
  /**
   * 阴影柔化：0 = PCF（默认，硬边、便宜）；1 = VSM（方差阴影，宽半影）。
   *
   * three r187 废弃了 PCFSoftShadowMap（用了会退化成 PCF），想要柔和阴影只剩 VSM。
   * VSM 的代价：每盏投影灯多两遍高斯模糊、有 light bleeding 风险，且 receiver 也
   * 会投阴影；所以默认关，由调用者按美术需求开。
   */
  shadowSoftness: number;
  /**
   * VSM 半影半径（像素，只在 shadowSoftness=1 时生效）。0 = three 默认 1。
   * 调大 = 影子更软、边缘过渡更宽。
   */
  shadowRadius: number;
}

export const DEFAULT_QUALITY: QualityParams = {
  dprCap: 0,
  shadowSize: 2048,
  shadowDistance: 0,
  castShadowMinHeight: 0,
  shadowLights: 2,
  shadowUpdateHz: 0,
  shadowSoftness: 0,
  shadowRadius: 1,
};

/** 画质参数的合法范围；`describe()` 直接引用，不另写一份 */
export const QUALITY_RANGES: Record<keyof QualityParams, [number, number]> = {
  dprCap: [0, 4],
  shadowSize: [256, 4096],
  shadowDistance: [0, 100],
  castShadowMinHeight: [0, 5],
  shadowLights: [0, 2],
  shadowUpdateHz: [0, 120],
  shadowSoftness: [0, 1],
  shadowRadius: [0, 16],
};

/** `setQuality` 能收的键 = 画质 + 管线的全部键；两组在这里交汇 */
export type QualityInput = Partial<QualityParams & PipelineParams>;

const QUALITY_KEYS = new Set<string>(Object.keys(DEFAULT_QUALITY));

/** 管线侧可接受的键（含 mixed，它们按 topology 处理但语义上是"半即时"） */
const PIPELINE_KEYS = new Set<string>([
  ...PIPELINE_UNIFORM_KEYS, ...PIPELINE_TOPOLOGY_KEYS, ...PIPELINE_MIXED_KEYS,
]);

export interface SplitQuality {
  /** 要交给 `setPipeline` 的那部分（已剔除画质键） */
  pipeline: Partial<PipelineParams>;
  /** 要落到渲染器/灯/物件上的那部分（已 clamp） */
  quality: Partial<QualityParams>;
  warnings: Warning[];
}

/**
 * 向下取 2 的幂：投影贴图不是 2 的幂时过滤与 mip 都会退化。
 *
 * 取 floor 而不是 round，是因为这个参数的名字是"上限"：写 3000 的人想要的是
 * "别超过 3000"，round 会把它抬到 4096 —— 比他要求的多花 2.3 倍显存。
 */
function snapPow2(n: number): number {
  const t = Math.floor(Math.log2(Math.max(1, n)));
  return 2 ** t;
}

/**
 * 把一个混合 patch 拆成两半并做范围校验。
 *
 * 抽成纯函数是为了能在 node 里单测 —— `HomeRenderer` 需要 WebGL 上下文，
 * 但那不该是"参数校验有没有生效"的借口。
 */
export function splitQuality(input: QualityInput): SplitQuality {
  const warnings: Warning[] = [];
  const pipeline: Record<string, unknown> = {};
  const quality: Record<string, number> = {};
  const known = new Set<string>([...PIPELINE_KEYS, ...QUALITY_KEYS]);

  for (const [key, raw] of Object.entries(input ?? {})) {
    if (raw === undefined) continue;
    if (!known.has(key)) {
      warnings.push({
        code: 'QUALITY_UNKNOWN_KEY',
        path: `setQuality.${key}`,
        message: `不认识的画质参数 ${key}，已忽略（现有：${[...known].join(', ')}）`,
      });
      continue;
    }
    if (QUALITY_KEYS.has(key)) {
      const [lo, hi] = QUALITY_RANGES[key as keyof QualityParams];
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        warnings.push({
          code: 'QUALITY_BAD_VALUE',
          path: `setQuality.${key}`,
          message: `${key} 需要一个数字，收到 ${String(raw)}，已忽略`,
        });
        continue;
      }
      let v = Math.min(hi, Math.max(lo, n));
      /* clamp 告警只在"原始值本来就不在范围内"时发。不能拿 clamp 后的值比 ——
         下面 2 的幂取整也会改变 v，那会变成假告警（1000 在范围内，却报"超出范围"）。 */
      const outOfRange = n < lo || n > hi;
      if (key === 'shadowSize') {
        const snapped = snapPow2(v);
        if (snapped !== v) {
          warnings.push({
            code: 'QUALITY_SNAPPED',
            path: 'setQuality.shadowSize',
            message: `阴影贴图边长向下取 2 的幂（它是上限）：${v} → ${snapped}`,
          });
        }
        v = Math.min(hi, Math.max(lo, snapped));
      }
      if (key === 'shadowLights') v = Math.round(v);
      if (outOfRange) {
        warnings.push({
          code: 'QUALITY_CLAMPED',
          path: `setQuality.${key}`,
          message: `${key} 超出范围，已收到 ${lo}~${hi}：${n} → ${v}`,
        });
      }
      quality[key] = v;
      continue;
    }
    pipeline[key] = raw;
  }

  return { pipeline: pipeline as Partial<PipelineParams>, quality: quality as Partial<QualityParams>, warnings };
}
