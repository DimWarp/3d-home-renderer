/**
 * 能力清单：库主动告诉调用者"有哪些参数、默认值、改它会发生什么"。
 *
 * 这里只声明库**真的做得到**的事。`affects:'uniform'` 的参数必须满足
 * 验收 #24：改它绝不重建 composer，而且下一次渲染真的生效。
 * 分类常量从 createPipeline 引入，不在这里另写一份，避免两边漂移。
 *
 * **参数名不带前缀**：`aoStrength` / `dprCap` / `exposure`。
 * describe 的 `key`、`setRender` 的键、快照的键是同一套名字 —— 调用者不必记住
 * "这个键原来属于哪个 setter"。
 */
import {
  DEFAULT_PIPELINE, type PipelineParams,
} from '../pipeline/createPipeline.js';
import { DEFAULT_QUALITY, QUALITY_RANGES, type QualityParams } from '../core/quality.js';
import {
  BACKGROUND_KINDS, DEFAULT_IMAGING, IMAGING_RANGES, TONE_MAPPING_MODES, TONE_CURVES, RENDER_PRESETS,
  type BackgroundKind, type ImagingParams, type RenderPreset, type ToneMappingMode,
  type ToneCurveInfo,
} from '../core/imaging.js';
import { ENV_PRESETS } from '../env/preset.js';
import {
  BASES, BASE_ALIASES, resolveBase, type BaseDef, type MaterialCategory,
} from '../materials/surface/bases.js';
import {
  materialParamsFor, materialParamMatrix, FILE_MATERIAL_PARAMS, OVERLAY_PARAMS,
  categoryOf, type MaterialParamSchema,
} from '../materials/params.js';
import { OVERLAY_DEFAULT } from '../materials/pattern.js';
import { LIGHT_FIELDS, LIGHT_RANGES } from '../build/lights.js';

/** 参数在 IR 的哪一层（材质 / 实例 / 纹样 / 渲染 / 场景） */
export type ParamScope = 'material' | 'instance' | 'overlay' | 'render' | 'scene';

/**
 * 持久化归属：这个参数该写进**场景文件**还是**观看文件**。
 *
 * 判据一句话：改了它，房间本身变了吗？变了 → `content`；只是"看的方式"变了 → `view`。
 * 被时间曲线驱动的参数（环境强度、灯的颜色强度）算 `view` —— 它们描述"此刻"，
 * 不是"这个房间永远的样子"。
 */
export type ParamPersist = 'view' | 'content';

/** 五个大桶：面板的第一层分组 */
export interface ParamBucket {
  key: string;
  label: string;
}

/**
 * 渲染参数的一个**大项**（折叠块）。
 *
 * 为什么要库来声明：分组不是"界面喜好"，而是**特性边界** —— 关掉辉光整趟 pass 都不跑，
 * 关掉 AO 是强度归零，这些语义只有库知道。调用者如果自己按旧 `group` 分，只会得到
 * "管线 / 画质"两个筐，把 AO 半径和阴影预算堆在一起。
 */
export interface ParamSection {
  key: string;
  label: string;
  /** 属于哪个大桶（`buckets[].key`） */
  bucket: string;
  /**
   * 这一节的**整体开关**：哪个参数承载它、什么值代表关。
   *
   * 规则：**有独立渲染趟的用布尔**（`bloomOn` / `fogOn` / `dofOn`，off=false）——
   * 关掉真的少一趟；**没有独立趟的用强度归零**（`aoStrength`，off=0）——
   * 布尔省不到东西，只会多一个"关掉"和"归零"的区别要解释。
   * 阴影没有总开关：投不投影是逐灯的（光源详情卡里的 `shadow`）。
   * 调色这一趟永远在链上，所以它的"关"就是五系数归中性，没有 toggle。
   */
  toggle?: { key: string; off: boolean | number };
}
export type ParamAffects = 'uniform' | 'regroup' | 'geometry' | 'recompile';
export type ParamType = 'float' | 'int' | 'bool' | 'vec2' | 'vec3' | 'enum' | 'color' | 'texture';

export interface ParamSchema {
  key: string;
  label: string;
  /** 大桶的中文名（和 `buckets[].label` 一致），给不做二级分组的 UI 兜底 */
  group: string;
  /** 属于哪个折叠块（`sections[].key`）。缺省表示"调用者自己决定放哪" */
  section?: string;
  type: ParamType;
  /** 出厂默认值。做"恢复默认"用它，**不要**拿它当活值 */
  def: unknown;
  /** 当前活值。快照、面板回显用它 */
  value: unknown;
  scope: ParamScope;
  /** 持久化归属：场景文件还是观看文件 */
  persist: ParamPersist;
  /**
   * 派生参数：值由别的东西推出来（典型是 `dofFocus` 跟相机距离走）。
   * 派生值**不进快照** —— 存了也会被立刻覆盖，等于假数据。
   */
  derived?: true;
  affects: ParamAffects;
  cost: 'cheap' | 'medium' | 'expensive';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  /** enum 的候选项 */
  options?: string[];
  /** 生效前提，供调用者置灰控件（按"非零 / true"判断） */
  requires?: string[];
  /**
   * 生效前提的**精确值**：这些键必须**等于**给定值，控件才可编辑。
   * 典型是"曲线系数只在 toneMapping=custom 时可改" —— 用 `requires` 表达不了
   * "等于某个字符串"。
   */
  requiresValue?: Record<string, string | number>;
  /** 不能塞进 enum 的例外说明，UI 可以原样显示 */
  note?: string;
}

export interface DescribeAnimation {
  key: string;
  name: string;
  duration: number;
  tracks: number;
}

/** 一盏灯的**可编辑面**：哪些字段、范围多少、现在是什么值。UI 据此生成控件 */
export interface DescribeLightField {
  key: 'intensity' | 'color' | 'pos' | 'rot' | 'size' | 'dir' | 'distance' | 'decay' | 'angle' | 'penumbra' | 'shadow';
  type: 'float' | 'color' | 'vec3' | 'vec2' | 'bool';
  min?: number;
  max?: number;
  step?: number;
  /** 'rad' 的角度按弧度给（与 setLights 同口径），面板要显示成度数自己换算 */
  unit?: 'm' | 'rad' | 'cd';
}

export interface DescribeLight {
  /** IR 里的稳定 id；没写（或重复被降级）时是 null。**优先用它寻址** */
  id: string | null;
  /** `IR.lights.slots` 的下标，`setLights({slot})` 用它（没 id 时只能靠它） */
  slot: number;
  type: 'sun' | 'spot' | 'point' | 'area' | 'hemi';
  /** 当前值（库坐标：米 / Z-up；角度弧度）。形状随类型而定 */
  value: {
    intensity: number;
    color: string;
    /** 这盏灯想不想投影；sun/spot/point 有这一项 */
    shadow?: boolean;
    pos?: [number, number, number];
    /** spot = [rx, ry]，area = [rx, ry, rz]，弧度 */
    rot?: [number, number] | [number, number, number];
    /** area 的宽高（米） */
    size?: [number, number];
    dir?: [number, number];
    distance?: number;
    decay?: number;
    angle?: number;
    penumbra?: number;
  };
  /** 这盏灯能调什么。灯型不可改（`setScene` 时定死）；投影可逐灯改 */
  fields: DescribeLightField[];
  /** 当前是否真的在投影（只读镜像；要改走 `setLights({shadow})`） */
  castShadow: boolean;
  /** 强度是否被 `setLights` 压成 0（等价于"关着"） */
  off: boolean;
}

export interface DescribeResult {
  version: 1;
  capabilities: Record<string, 0 | 1>;
  params: ParamSchema[];
  /** 五个大桶，顺序即面板一级分组的顺序 */
  buckets: ParamBucket[];
  /** 折叠块，顺序即面板第二层从上到下的顺序 */
  sections: ParamSection[];
  /** 建议搭配（哪一刻的天空配哪张环境图）。**只是数据**，库不联动 */
  renderPresets: Record<string, RenderPreset>;
  /** 背景的四种填法，给 UI 选类型用 */
  backgroundKinds: readonly BackgroundKind[];
  /** 色调映射曲线名 */
  toneMappings: ToneMappingMode[];
  /** 每条曲线的具体说明（只读展示：内置曲线的系数写死在 three 里，改不了） */
  toneCurves: Record<ToneMappingMode, ToneCurveInfo>;
  /** 内建环境图预设名 */
  envPresets: string[];
  /** 可写进 IR.material.base 的名字（含别名） */
  bases: string[];
  /**
   * 每个基底属于**六大类**里的哪一类（木 / 石 / 金属 / 织物 / 涂料 / 透明）。
   * UI 拿它给下拉加前缀（"木-蜜色橡木"）、分组、配色，不用自己抄一张 base→类别 的表；
   * 和 `materialParams` 的裁剪口径同源（`generic` 兜底按 `paint` 归）。
   * 别名也在表里，值与它指向的基底一致。
   */
  baseCategory: Record<string, MaterialCategory>;
  /**
   * 每个基底的**内部**默认值（内核参数 / 配色 / 一块料多大）。
   * 它不是对外可调的旋钮 —— 对外的那套是 `materialParams`。
   */
  baseParams: Record<string, BaseParams>;
  /**
   * 每个基底的可调参数面，**已按类别裁剪**（木/石/金属/织物/涂料/透明）。
   * 调用者据此生成材质编辑器，不用自己抄一份表，也不会给织物放出清漆滑杆。
   */
  materialParams: Record<string, MaterialParamSchema[]>;
  /** 参数键 → 暴露它的类别。给文档与审查用 */
  materialParamMatrix: Record<string, MaterialCategory[]>;
  /**
   * **没有基底**的材质（GLB 原材质）的可调参数面。它不在六类矩阵里：
   * 没有程序化图案，能调的只有颜色/粗糙度/金属度/自发光/贴图层。
   */
  fileMaterialParams: MaterialParamSchema[];
  /**
   * 纹样层**逐项**参数面，按纹样种类各一份（对应 legacy 面板里的「纹 · xx」）。
   * 面板选了什么种类就渲染哪一份 —— 板条才有"错位行数"，方砖才有"砖边"；
   * 全塞一张表会出现"拖着没反应"的滑杆，看着像控件坏了。
   */
  overlayParams: Record<string, MaterialParamSchema[]>;
  /** 四种纹样的出厂工艺参数。UI 拿它把老场景里手写的 `pattern` 反推成"缩放几倍" */
  overlayDefault: Record<string, OverlayDefault>;
  /** 资产级动画片段清单：UI 从库拿，调用者不必再自己解析一遍 GLB */
  animations: Record<string, DescribeAnimation[]>;
  /**
   * 灯槽的**可编辑面**（槽位、类型、能调哪些字段、范围、当前值）。
   * 光源编辑器由它生成控件，页面不抄第二份表；增删灯不在其中
   * （灯的类型与数量在 `setScene` 时编译进 shader）。
   */
  lights: DescribeLight[];
}

/** 一种纹样的出厂工艺参数（米制） */
export interface OverlayDefault {
  cell: [number, number];
  /** 缝宽（米）/ 缝深 / 每块色差 / 缝色 */
  seam: number;
  depth: number;
  tint: number;
  color: string;
  /** 错缝规则与它的两个量（板条用；其它纹样给的是"不出错"的中性值） */
  stagger: 'random' | 'rows';
  rows: number;
  dist: number;
  /** 姿态：整层 90° 的出厂状态 + 每格姿态的缺省（三选一，缺省 none） */
  rotate: boolean;
  pose: 'none' | 'mirror' | 'rotate4' | 'tileRotate' | 'followRotate' | 'followRotate90';
}

export interface BaseParams {
  category: MaterialCategory;
  kernel: string;
  size: [number, number];
  colors: string[];
  params: number[];
  bump: number;
  labels: string[];
  ranges: [number, number, number][];
  /** 出厂随机种子：新建这个基底的材质时用它，保证"同一块料"每次选出来长得一样 */
  seed: number;
  metalness: number;
  sheen: number;
  clearcoat: number;
}

/** 当前实现的能力。0 不表示"以后不做"，只表示现在没有，调用者别生成控件 */
const CAPABILITIES: Record<string, 0 | 1> = {
  ao: 1,
  fog: 1,
  dof: 1,
  bloom: 1,
  grade: 1,
  shadows: 1,
  /* 调色：曝光 / 色调映射曲线（含可调系数）/ 影调五系数；背景与环境图各有自己的节 */
  imaging: 1,
  sky: 1,
  /* M3-1：只写矩阵的高频通道已经可用；结构 patch / 逐实例覆写还没做 */
  transforms: 1,
  /* M3-2：换槽位材质 / 改材质参数（只写 uniform）/ 显隐 */
  patch: 1,
  /* M2-4：颜色 / 法线 / ORM / 自发光 四路贴图，按 id 引用 `ir.textures` */
  textures: 1,
  /* M3-4：颜色 / 粗糙度 / 金属度可逐实例给，不拆组 */
  overrides: 1,
  /* 选中态仍然没有：库不替调用者判断"什么被选中" */
  selection: 0,
  overlay: 1,
  animation: 1,
  /* M4：composer 主缓冲带 samples，运行时可切 0/2/4 */
  msaa: 1,
  quality: 1,
  instancing: 1,
  sheen: 1,
  clearcoat: 1,
  anisotropy: 1,
  specular: 1,
  transmission: 1,
  triplanar: 0,
  glass: 1,
  /* 灯：按槽位改强度 / 颜色 / 位置 / 锥角。关灯用 intensity:0，不重编译 */
  lights: 1,
  /* 快照：getRenderState / setRenderState（不缓存，每次现算） */
  state: 1,
};

/** 五个大桶，顺序 = 面板一级分组顺序 */
export const RENDER_BUCKETS: ParamBucket[] = [
  /* 曝光 / 色调映射 / 对比饱和这些是同一件事的三个层次（先压高光、再微调影调），
     拆成两个大项只会让人在两个折叠块之间来回找 */
  { key: 'grade', label: '调色' },
  /* 环境光、天空背景、影子都是"光从哪来、落在哪"，合成一桶 */
  { key: 'light', label: '环境&光影' },
  { key: 'post', label: '后处理' },
  { key: 'res', label: '分辨率与抗锯齿' },
];

/**
 * 折叠块表：面板上一节一个块，标题右侧一个总开关（有的话）。
 * 顺序 = 面板顺序。`sched`（调度与预算）是第二批，表里先不占位。
 */
const RENDER_SECTIONS: ParamSection[] = [
  /* 桶叫「调色」，节叫「影调」：一级说的是这件事，二级说的是这一节管什么。
     两个都叫「调色」会在面板上连出两行一样的字，看着像 bug。 */
  { key: 'grade', label: '影调', bucket: 'grade' },
  { key: 'env', label: '环境光', bucket: 'light' },
  { key: 'background', label: '背景', bucket: 'light' },
  { key: 'shadow', label: '阴影', bucket: 'light' },
  { key: 'ao', label: '环境光遮蔽', bucket: 'post', toggle: { key: 'aoStrength', off: 0 } },
  { key: 'bloom', label: '辉光', bucket: 'post', toggle: { key: 'bloomOn', off: false } },
  { key: 'fog', label: '雾与光轴', bucket: 'post', toggle: { key: 'fogOn', off: false } },
  { key: 'dof', label: '景深', bucket: 'post', toggle: { key: 'dofOn', off: false } },
  { key: 'res', label: '分辨率', bucket: 'res' },
];

const BUCKET_LABEL = Object.fromEntries(RENDER_BUCKETS.map((b) => [b.key, b.label]));

/**
 * 一盏灯的 schema：字段按类型挑（`LIGHT_FIELDS` 就是 setLights 的白名单），
 * 数值范围取 `LIGHT_RANGES`。**不给** UI 抄表的机会。
 */
export function describeLights(
  slots: readonly ({
    slot: number; id?: string | null; type: DescribeLight['type']; castShadow: boolean;
    value: DescribeLight['value'];
  } | null)[],
): DescribeLight[] {
  const r = (k: keyof typeof LIGHT_RANGES) => LIGHT_RANGES[k];
  return slots.filter((x): x is NonNullable<typeof x> => !!x).map((l) => {
    const keys = LIGHT_FIELDS[l.type] ?? new Set<string>();
    const fields: DescribeLightField[] = [];
    if (keys.has('intensity')) {
      fields.push({ key: 'intensity', type: 'float', min: r('intensity')[0], max: r('intensity')[1], step: r('intensity')[2], unit: 'cd' });
    }
    if (keys.has('color')) fields.push({ key: 'color', type: 'color' });
    if (keys.has('shadow')) fields.push({ key: 'shadow', type: 'bool' });
    if (keys.has('pos')) fields.push({ key: 'pos', type: 'vec3', unit: 'm' });
    if (keys.has('size')) {
      const sr = r('size');
      fields.push({ key: 'size', type: 'vec2', unit: 'm', min: sr[0], max: sr[1], step: sr[2] });
    }
    if (keys.has('rot')) {
      const rr = r('rot');
      fields.push({
        key: 'rot', type: l.type === 'spot' ? 'vec2' : 'vec3', unit: 'rad',
        min: rr[0], max: rr[1], step: rr[2],
      });
    }
    if (keys.has('dir')) fields.push({ key: 'dir', type: 'vec2', unit: 'rad' });
    if (keys.has('distance')) {
      fields.push({ key: 'distance', type: 'float', min: r('distance')[0], max: r('distance')[1], step: r('distance')[2], unit: 'm' });
    }
    if (keys.has('decay')) {
      fields.push({ key: 'decay', type: 'float', min: r('decay')[0], max: r('decay')[1], step: r('decay')[2] });
    }
    if (keys.has('angle')) {
      fields.push({ key: 'angle', type: 'float', min: r('angle')[0], max: r('angle')[1], step: r('angle')[2], unit: 'rad' });
    }
    if (keys.has('penumbra')) {
      fields.push({ key: 'penumbra', type: 'float', min: r('penumbra')[0], max: r('penumbra')[1], step: r('penumbra')[2] });
    }
    return {
      slot: l.slot, id: l.id ?? null, type: l.type, value: l.value, fields,
      castShadow: l.castShadow, off: l.value.intensity <= 0,
    };
  });
}

export function describeRenderer(
  current: PipelineParams = DEFAULT_PIPELINE,
  currentQuality: QualityParams = DEFAULT_QUALITY,
  currentImaging: ImagingParams = DEFAULT_IMAGING,
  animations: Record<string, DescribeAnimation[]> = {},
  lights: DescribeLight[] = [],
): DescribeResult {
  const bases = [...new Set([
    ...Object.keys(BASES),
    ...Object.keys(BASE_ALIASES).filter((n) => resolveBase(n) !== null),
  ])];
  const r = (k: keyof typeof QUALITY_RANGES) => QUALITY_RANGES[k];
  const q = currentQuality;
  const im = currentImaging;
  const ir = IMAGING_RANGES;

  /** 每一项都要写 group（大桶名）与 section（折叠块），写错测试会抓出来 */
  const groupOf = (section: string): string =>
    BUCKET_LABEL[RENDER_SECTIONS.find((s) => s.key === section)?.bucket ?? ''] ?? '';

  /* 渲染参数统一：scope 都是 render，persist 按上面的判据给 */
  const R = (
    p: Omit<ParamSchema, 'scope' | 'group'> & { group?: string },
  ): ParamSchema => ({
    scope: 'render',
    group: p.group ?? groupOf(p.section ?? ''),
    ...p,
  });

  const params: ParamSchema[] = [
    /* ── 成像 ─────────────────────────────────────── */
    R({
      key: 'exposure', label: '曝光', section: 'grade', type: 'float',
      def: DEFAULT_IMAGING.exposure, value: im.exposure,
      min: ir.exposure[0], max: ir.exposure[1], step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '全库唯一的曝光（写 toneMappingExposure）。默认 0.93 = 旧版环境曝光 1 × 旧调色里的 0.93',
    }),
    R({
      key: 'toneMapping', label: '色调映射', section: 'grade', type: 'enum',
      def: DEFAULT_IMAGING.toneMapping, value: im.toneMapping,
      options: TONE_MAPPING_MODES, persist: 'view',
      /* 选 custom 会增删一整趟 pass —— 不是 uniform 级 */
      affects: 'regroup', cost: 'cheap',
      note: '把线性 HDR 压成屏幕能显示的 0~1。六条内置曲线的系数写死在 three 里（只能选），'
        + 'custom 走本库的曲线：出厂值就是 ACES 的拟合系数，改哪个数都能看出变化',
    }),
    ...(['toneA', 'toneB', 'toneC', 'toneD', 'toneE', 'toneF'] as const).map((k, i) => R({
      key: k,
      label: ['曲线 A（分子 x²）', '曲线 B（分子 x）', '曲线 C（分子常数）',
        '曲线 D（分母 x²）', '曲线 E（分母 x）', '曲线 F（分母常数）'][i]!,
      section: 'grade', type: 'float' as const,
      def: (DEFAULT_PIPELINE as unknown as Record<string, number>)[k]!,
      value: (current as unknown as Record<string, number>)[k]!,
      min: -4, max: 4, step: 0.0001,
      persist: 'view' as const, affects: 'uniform' as const, cost: 'cheap' as const,
      requiresValue: { toneMapping: 'custom' },
      note: '曲线 = (A·x²+B·x+C)/(D·x²+E·x+F)，套在 ACES 输入/输出矩阵之间。'
        + '抬 C 暗部发灰；抬 F 整条压暗；抬 D 高光提前滚落',
    })),
    R({
      key: 'background', label: '背景', section: 'background', type: 'texture',
      def: DEFAULT_IMAGING.background, value: im.background,
      persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '三种填法：#rrggbb 纯色 / 已加载的贴图 / { zenith, horizon, band?, ground? } 程序化天空',
    }),
    R({
      key: 'backgroundIntensity', label: '背景亮度', section: 'background', type: 'float',
      def: DEFAULT_IMAGING.backgroundIntensity, value: im.backgroundIntensity,
      min: ir.backgroundIntensity[0], max: ir.backgroundIntensity[1], step: 0.05,
      persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '仅图类背景（贴图 / 环境图 / 程序化天空）生效，纯色背景时无作用',
    }),
    R({
      key: 'backgroundBlurriness', label: '背景虚化', section: 'background', type: 'float',
      def: DEFAULT_IMAGING.backgroundBlurriness, value: im.backgroundBlurriness,
      min: ir.backgroundBlurriness[0], max: ir.backgroundBlurriness[1], step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'medium',
      note: '>0 会让 three 为背景单独烘一张 PMREM（一次），之后才是免费的。默认 0 = 不烘。'
        + '仅图类背景生效',
    }),

    /* ── 调色（没有总开关：关掉省不到东西，五系数归中性就是关） ── */
    R({
      key: 'gradeContrast', label: '对比', section: 'grade', type: 'float',
      def: DEFAULT_PIPELINE.gradeContrast, value: current.gradeContrast,
      min: 0.2, max: 3, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '围绕 18% 灰卡转，中间调不动；1 = 不调',
    }),
    R({
      key: 'gradeSaturation', label: '饱和', section: 'grade', type: 'float',
      def: DEFAULT_PIPELINE.gradeSaturation, value: current.gradeSaturation,
      min: 0, max: 2, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', note: '1 = 不调，0 = 全灰',
    }),
    R({
      key: 'gradeTemperature', label: '色温', section: 'grade', type: 'float',
      def: DEFAULT_PIPELINE.gradeTemperature, value: current.gradeTemperature,
      min: -1, max: 1, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', note: '正数偏暖（提红压蓝），0 = 不调',
    }),
    R({
      key: 'gradeLift', label: '抬阴影', section: 'grade', type: 'float',
      def: DEFAULT_PIPELINE.gradeLift, value: current.gradeLift,
      min: 0, max: 0.2, step: 0.001,
      persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '按 (1-smoothstep) 加权垫起暗部，纯黑仍然纯黑；0 = 不调',
    }),
    R({
      key: 'gradeVignette', label: '暗角', section: 'grade', type: 'float',
      def: DEFAULT_PIPELINE.gradeVignette, value: current.gradeVignette,
      min: 0, max: 1, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', note: '四角二次方压暗；0 = 不调',
    }),

    /* ── 环境光（环境图是"照亮房间的光"，持久化归内容） ──────── */
    R({
      key: 'environment', label: '环境图', section: 'env', type: 'enum',
      def: DEFAULT_IMAGING.environment, value: im.environment,
      options: ENV_PRESETS, persist: 'content', affects: 'recompile', cost: 'expensive',
      note: '预设名或已加载的等距柱状贴图。换它要重烘一次环境贴图（几十毫秒，只一次）',
    }),
    R({
      key: 'environmentIntensity', label: '环境强度', section: 'env', type: 'float',
      def: DEFAULT_IMAGING.environmentIntensity, value: im.environmentIntensity,
      min: ir.environmentIntensity[0], max: ir.environmentIntensity[1], step: 0.05,
      persist: 'view', affects: 'uniform', cost: 'cheap', note: '0 = 没有环境光（夜里只留灯）',
    }),
    R({
      key: 'environmentRotation', label: '环境旋转', section: 'env', type: 'float',
      def: DEFAULT_IMAGING.environmentRotation, value: im.environmentRotation,
      step: 0.01, unit: 'rad', persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '只绕竖直轴。转别的轴会把地平线转歪 —— 方向性交给主光',
    }),

    /* ── 阴影 ───────────────────────────────────────
       没有"可投影灯数"这个全局预算：投影开关是逐灯的（光源详情卡 → 投影），
       每盏投影灯 = 每帧多一趟深度渲染，代价由用户逐灯权衡。这一节只管"怎么投"。 */
    R({
      key: 'shadowSize', label: '阴影贴图上限', section: 'shadow', type: 'int',
      def: DEFAULT_QUALITY.shadowSize, value: q.shadowSize,
      min: r('shadowSize')[0], max: r('shadowSize')[1], step: 512,
      options: ['256', '512', '1024', '2048', '4096'],
      persist: 'view', affects: 'uniform', cost: 'medium',
      note: '方向光用这个值（升降都生效），聚光只做上限（≤1024）；向下取 2 的幂。'
        + '2048→4096 只在影子边缘有像素级差别，代价是 4 倍显存',
    }),
    R({
      key: 'shadowUpdateHz', label: '阴影更新频率', section: 'shadow', type: 'float',
      def: DEFAULT_QUALITY.shadowUpdateHz, value: q.shadowUpdateHz,
      min: r('shadowUpdateHz')[0], max: r('shadowUpdateHz')[1], step: 1,
      unit: 'Hz', persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '0 = 每帧。动画/拖动期间降到 15 几乎看不出差别，成本只剩 1/4',
    }),
    R({
      key: 'shadowAlgorithm', label: '阴影柔化算法', section: 'shadow', type: 'enum',
      def: DEFAULT_QUALITY.shadowAlgorithm, value: q.shadowAlgorithm,
      options: ['pcf', 'vsm'],
      persist: 'view', affects: 'uniform', cost: 'expensive',
      note: 'pcf = 硬边、便宜；vsm = 宽半影，每盏投影灯多两遍模糊，有漏光风险。'
        + '这是换算法（shadow map 的生成与采样方式不同），不是调节柔化程度',
    }),
    R({
      key: 'shadowRadius', label: '半影半径', section: 'shadow', type: 'float',
      def: DEFAULT_QUALITY.shadowRadius, value: q.shadowRadius,
      min: r('shadowRadius')[0], max: r('shadowRadius')[1], step: 0.5,
      persist: 'view', affects: 'uniform', cost: 'cheap',
      note: '两种柔化模式都生效：PCF 拿它放大采样核、VSM 拿它当高斯半径。调大 = 影子更软',
    }),

    /* ── 后处理 ───────────────────────────────────── */
    R({
      key: 'aoStrength', label: 'AO 强度', section: 'ao', type: 'float',
      def: DEFAULT_PIPELINE.aoStrength, value: current.aoStrength,
      min: 0, max: 6, step: 0.05,
      persist: 'view', affects: 'regroup', cost: 'medium',
      note: '正值之间即时；0 ↔ 正值会摘/挂 AO pass（这一节的整体开关也是它）',
    }),
    R({
      key: 'aoRadius', label: 'AO 半径', section: 'ao', type: 'float',
      def: DEFAULT_PIPELINE.aoRadius, value: current.aoRadius,
      min: 0.05, max: 2, step: 0.01, unit: 'm',
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['aoStrength'],
    }),
    R({
      key: 'aoScale', label: 'AO 缓冲比例', section: 'ao', type: 'float',
      def: DEFAULT_PIPELINE.aoScale, value: current.aoScale,
      min: 0.25, max: 1, step: 0.05,
      persist: 'view', affects: 'regroup', cost: 'medium', requires: ['aoStrength'],
    }),
    R({
      key: 'bloomOn', label: '辉光', section: 'bloom', type: 'bool',
      def: DEFAULT_PIPELINE.bloomOn, value: current.bloomOn,
      persist: 'view', affects: 'regroup', cost: 'medium',
    }),
    R({
      key: 'bloomStrength', label: '辉光强度', section: 'bloom', type: 'float',
      def: DEFAULT_PIPELINE.bloomStrength, value: current.bloomStrength,
      min: 0, max: 3, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['bloomOn'],
      note: '0 只是强度为零，这一趟仍然会跑 5 级 mip —— 要真的省掉请关整节',
    }),
    R({
      key: 'bloomRadius', label: '辉光半径', section: 'bloom', type: 'float',
      def: DEFAULT_PIPELINE.bloomRadius, value: current.bloomRadius,
      min: 0, max: 1, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['bloomOn'],
      note: '光晕铺多开。0 是一圈紧贴物体的边，1 是整片糊',
    }),
    R({
      key: 'bloomThreshold', label: '辉光阈值', section: 'bloom', type: 'float',
      def: DEFAULT_PIPELINE.bloomThreshold, value: current.bloomThreshold,
      min: 0, max: 2, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['bloomOn'],
      note: '多亮才开始发光：调高只有窗/灯这种真正过曝的地方晕，调低整间屋子都发灰',
    }),
    R({
      key: 'bloomScale', label: '起始缓冲比例', section: 'bloom', type: 'float',
      def: DEFAULT_PIPELINE.bloomScale, value: current.bloomScale,
      min: 0.25, max: 1, step: 0.05,
      persist: 'view', affects: 'regroup', cost: 'medium', requires: ['bloomOn'],
    }),
    R({
      key: 'fogOn', label: '雾与光轴', section: 'fog', type: 'bool',
      def: DEFAULT_PIPELINE.fogOn, value: current.fogOn,
      persist: 'view', affects: 'regroup', cost: 'medium',
      note: 'IR 的 atmosphere.fog.density=0 时也会自动摘掉',
    }),
    R({
      key: 'fogDensity', label: '雾浓度', section: 'fog', type: 'float',
      def: DEFAULT_PIPELINE.fogDensity, value: current.fogDensity,
      min: 0, max: 0.08, step: 0.001,
      persist: 'view', affects: 'regroup', cost: 'medium', requires: ['fogOn'],
      note: '0 = 没有雾（这一趟 pass 被摘掉）；正值之间即时生效',
    }),
    R({
      key: 'fogShaft', label: '光轴强度', section: 'fog', type: 'float',
      def: DEFAULT_PIPELINE.fogShaft, value: current.fogShaft,
      min: 0, max: 1, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['fogOn'],
      note: '从窗口透进来那束光有多亮。黄昏偏橙是因为它吃太阳色，不是单独一个色温参数',
    }),
    R({
      key: 'fogUniform', label: '均匀雾比例', section: 'fog', type: 'float',
      def: DEFAULT_PIPELINE.fogUniform, value: current.fogUniform,
      min: 0, max: 1, step: 0.01,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['fogOn'],
      note: '0 = 全按体积盒算（房间边界清楚）；1 = 整片均匀（更平、更"闷"）',
    }),
    R({
      key: 'fogHaze', label: '空气本色', section: 'fog', type: 'color',
      def: DEFAULT_PIPELINE.fogHaze, value: current.fogHaze,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['fogOn'],
      note: '雾/霾的颜色。太阳色会再往上染 22%，所以黄昏时那束光自己会偏橙',
    }),
    R({
      key: 'fogScale', label: '雾缓冲比例', section: 'fog', type: 'float',
      def: DEFAULT_PIPELINE.fogScale, value: current.fogScale,
      min: 0.1, max: 1, step: 0.05,
      persist: 'view', affects: 'regroup', cost: 'medium', requires: ['fogOn'],
      note: '**成本旋钮**：雾是低频信号，降分辨率几乎看不出来（1/4 → 1/16 像素量）。'
        + '拖了观感没变化是正常的 —— 它省的是填充率，不是改样子',
    }),
    R({
      key: 'dofOn', label: '景深', section: 'dof', type: 'bool',
      def: DEFAULT_PIPELINE.dofOn, value: current.dofOn,
      persist: 'view', affects: 'uniform', cost: 'cheap',
    }),
    R({
      key: 'dofAperture', label: '光圈', section: 'dof', type: 'float',
      def: DEFAULT_PIPELINE.dofAperture, value: current.dofAperture,
      min: 0, max: 8, step: 0.1,
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['dofOn'],
    }),
    R({
      key: 'dofMaxCoC', label: '最大弥散圆', section: 'dof', type: 'float',
      def: DEFAULT_PIPELINE.dofMaxCoC, value: current.dofMaxCoC,
      min: 0, max: 24, step: 0.5, unit: 'px',
      persist: 'view', affects: 'uniform', cost: 'cheap', requires: ['dofOn'],
    }),
    R({
      key: 'dofFocus', label: '对焦距离', section: 'dof', type: 'enum',
      def: DEFAULT_PIPELINE.dofFocus,
      value: current.dofFocus === 'auto' ? 'auto' : String(current.dofFocus),
      options: ['auto'], unit: 'm', persist: 'view', affects: 'uniform', cost: 'cheap',
      requires: ['dofOn'], derived: true,
      note: "填 'auto' 或米数；米数由调用者按 controls.target 算。派生值，不进快照",
    }),

    /* ── 分辨率与抗锯齿 ────────────────────────────── */
    R({
      key: 'dprCap', label: '像素比', section: 'res', type: 'float',
      def: DEFAULT_QUALITY.dprCap, value: q.dprCap,
      min: r('dprCap')[0], max: r('dprCap')[1], step: 0.05,
      persist: 'view', affects: 'uniform', cost: 'medium',
      note: '绝对值：缓冲 = CSS × 这个数（2 = 超采样，0.5 = 半分辨率）。'
        + '高分屏上取 1 意味着缓冲只有物理像素的一半，细缝会发虚',
    }),
    R({
      key: 'msaa', label: 'MSAA', section: 'res', type: 'int',
      def: DEFAULT_PIPELINE.msaa, value: current.msaa,
      min: 0, max: 4, step: 2, options: ['0', '2', '4'],
      persist: 'view', affects: 'regroup', cost: 'expensive',
      note: '只管**几何边缘**；shader 里算出来的覆盖率（细花纹的走样）它管不了。'
        + '改它要重建 render target（不是 renderer 的 antialias，那个创建后改不了）',
    }),
  ];

  const baseParams: Record<string, BaseParams> = {};
  const materialParams: Record<string, MaterialParamSchema[]> = {};
  /* 六类归口：和 materialParams 的裁剪用同一个映射（generic → paint）。
     BaseParams.category 是基底**声明**的原值（兜底基底写的是 generic），
     这里是"它按哪一类的参数面走"，UI 要的是后者。 */
  const baseCategory: Record<string, MaterialCategory> = {};
  const fromDef = (def: BaseDef): BaseParams => ({
    category: def.category,
    kernel: def.kernel,
    size: [...def.size] as [number, number],
    colors: [...def.colors],
    params: [...def.params],
    bump: def.bump,
    labels: [...def.labels],
    ranges: def.ranges.map((rr) => [...rr] as [number, number, number]),
    seed: def.seed,
    metalness: def.metalness ?? 0,
    sheen: def.sheen ?? 0,
    clearcoat: def.clearcoat ?? 0,
  });
  for (const [name, def] of Object.entries(BASES)) {
    baseParams[name] = fromDef(def);
    materialParams[name] = materialParamsFor(def);
    baseCategory[name] = categoryOf(def);
  }
  for (const alias of Object.keys(BASE_ALIASES)) {
    const def = resolveBase(alias);
    if (def) {
      baseParams[alias] = fromDef(def);
      materialParams[alias] = materialParamsFor(def);
      baseCategory[alias] = categoryOf(def);
    }
  }

  return {
    version: 1,
    capabilities: { ...CAPABILITIES },
    params,
    buckets: RENDER_BUCKETS,
    sections: RENDER_SECTIONS,
    renderPresets: RENDER_PRESETS,
    backgroundKinds: BACKGROUND_KINDS,
    toneMappings: TONE_MAPPING_MODES,
    toneCurves: TONE_CURVES,
    envPresets: ENV_PRESETS,
    bases,
    baseCategory,
    baseParams,
    materialParams,
    materialParamMatrix: materialParamMatrix(),
    fileMaterialParams: FILE_MATERIAL_PARAMS,
    overlayParams: OVERLAY_PARAMS,
    overlayDefault: Object.fromEntries(Object.entries(OVERLAY_DEFAULT).map(([k, d]) => [
      k, { ...d, cell: [...d.cell] as [number, number] },
    ])),
    animations,
    lights,
  };
}
