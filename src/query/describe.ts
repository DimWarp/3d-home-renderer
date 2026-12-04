/**
 * 能力清单：库主动告诉调用者"有哪些参数、默认值、改它会发生什么"。
 *
 * 这里只声明库**真的做得到**的事。`affects:'uniform'` 的参数必须满足
 * 验收 #24：改它绝不重建 composer，而且下一次渲染真的生效。
 * 分类常量从 createPipeline 引入，不在这里另写一份，避免两边漂移。
 */
import {
  DEFAULT_PIPELINE, type PipelineParams,
} from '../pipeline/createPipeline.js';
import { DEFAULT_QUALITY, QUALITY_RANGES, type QualityParams } from '../core/quality.js';
import {
  BASES, BASE_ALIASES, resolveBase, type BaseDef, type MaterialCategory,
} from '../materials/surface/bases.js';
import {
  materialParamsFor, materialParamMatrix, FILE_MATERIAL_PARAMS, OVERLAY_PARAMS,
  categoryOf, type MaterialParamSchema,
} from '../materials/params.js';
import { OVERLAY_DEFAULT } from '../materials/pattern.js';

export type ParamScope = 'material' | 'instance' | 'overlay' | 'render' | 'scene';

/**
 * 渲染参数的一个**大项**（AO / 阴影 / 辉光 / 雾 / 景深 / 调色 / 分辨率）。
 *
 * 为什么要库来声明：分组不是"界面喜好"，而是**特性边界** —— 关掉辉光整趟 pass 都不跑，
 * 关掉 AO 是强度归零，这些语义只有库知道。调用者如果自己按 `group` 分，只会得到
 * "管线 / 画质"两个筐，把 AO 半径和阴影预算堆在一起。
 */
export interface ParamSection {
  key: string;
  label: string;
  /**
   * 这一节的**整体开关**：哪个参数承载它、什么值代表关。
   *
   * 两种形态：bool 型直接就是开关（`bloomOn`，off=false）；强度型用 0 表示关
   * （`aoStrength` / `shadowLights`，off=0）。没有总开关的节（分辨率与抗锯齿）
   * 不写这一项，UI 就不画勾选框。
   */
  toggle?: { key: string; off: boolean | number };
}
export type ParamAffects = 'uniform' | 'regroup' | 'geometry' | 'recompile';
export type ParamType = 'float' | 'int' | 'bool' | 'vec2' | 'vec3' | 'enum' | 'color' | 'texture';

export interface ParamSchema {
  key: string;
  label: string;
  group: string;
  /**
   * 属于哪个**大项**（`sections[].key`）。UI 拿它把参数收进折叠节里；
   * 缺省表示"调用者自己决定放哪"。`group` 仍然是数据来源（管线 / 画质），
   * 两者不是一回事：同一个 group 会拆到好几个大项里（管线 → AO / 辉光 / 雾…）。
   */
  section?: string;
  type: ParamType;
  def: unknown;
  scope: ParamScope;
  affects: ParamAffects;
  cost: 'cheap' | 'medium' | 'expensive';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  /** enum 的候选项 */
  options?: string[];
  /** 生效前提，供调用者置灰控件 */
  requires?: string[];
  /** 不能塞进 enum 的例外说明，UI 可以原样显示 */
  note?: string;
}

export interface DescribeAnimation {
  key: string;
  name: string;
  duration: number;
  tracks: number;
}

export interface DescribeResult {
  version: 1;
  capabilities: Record<string, 0 | 1>;
  params: ParamSchema[];
  /** 渲染参数的大项，顺序即面板上从上到下的顺序 */
  sections: ParamSection[];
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
   * 它不是对外可调的旋钮 —— 对外的那套是 `materialParams`（§8.8 的 29 项）。
   */
  baseParams: Record<string, BaseParams>;
  /**
   * 每个基底的可调参数面，**已按类别裁剪**（木/石/金属/织物/涂料/透明）。
   * 调用者据此生成材质编辑器，不用自己抄一份表，也不会给织物放出清漆滑杆。
   */
  materialParams: Record<string, MaterialParamSchema[]>;
  /** §8.8 的「有/无」矩阵本体：参数键 → 暴露它的类别。给文档与审查用 */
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
   * 每一项的 `ir` 就是 `patch({op:'materialParams'})` 的字段名（`overlaySeam` 等）。
   */
  overlayParams: Record<string, MaterialParamSchema[]>;
  /**
   * 四种纹样（`overlayTexture` 的下拉值）的**出厂工艺参数**：格子 / 缝宽 / 缝深 /
   * 块间色差 / 缝色。给两件事用：UI 拿它把老场景里手写的 `pattern` 反推成
   * "缩放几倍"（`pattern.cell ÷ 出厂格子`），以及审查"这条缝是从哪来的"。
   * 调用者不该自己抄这张表 —— 库内 normalize 与 patch 用的就是同一份。
   */
  overlayDefault: Record<string, OverlayDefault>;
  /** 资产级动画片段清单：UI 从库拿，调用者不必再自己解析一遍 GLB */
  animations: Record<string, DescribeAnimation[]>;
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
  /* M3-1：只写矩阵的高频通道已经可用；结构 patch / 逐实例覆写还没做 */
  transforms: 1,
  /* M3-2：换槽位材质 / 改材质参数（只写 uniform）/ 显隐 */
  patch: 1,
  /* M2-4：颜色 / 法线 / ORM / 自发光 四路贴图，按 id 引用 `ir.textures` */
  textures: 1,
  /* M3-4：颜色 / 粗糙度 / 金属度可逐实例给，不拆组（前提见 roadmap 的维度表） */
  overrides: 1,
  /* 选中态仍然没有：库不替调用者判断"什么被选中"。
     但已经有 overlay 挂载点，调用者可以自己把线框挂进渲染场景 */
  selection: 0,
  overlay: 1,
  /* 动画时间轴在库内，节点树仍归调用者 */
  animation: 1,
  /* M4：composer 主缓冲带 samples，运行时可切 0/2/4 */
  msaa: 1,
  /* M4：setQuality 的画质档位（像素比上限 + 阴影预算） */
  quality: 1,
  /* M3-3：同几何同材质的物件并成 InstancedMesh */
  instancing: 1,
  /* §8.8：清漆 / 柔光 / 各向异性 / 镜面 / 真折射都走 MeshPhysicalMaterial 直映射 */
  sheen: 1,
  clearcoat: 1,
  anisotropy: 1,
  specular: 1,
  transmission: 1,
  triplanar: 0,
  /* 程序化玻璃：透明混合 + 菲涅耳 + IBL 反射（不走 three 的 transmission，
     那个一开就要把整个场景再渲一遍）。见 bases.glass */
  glass: 1,
  /* 灯：按槽位改强度 / 颜色 / 位置 / 锥角。关灯用 intensity:0，不重编译 */
  lights: 1,
};

/**
 * 渲染参数的**大项**表：面板上一节一个折叠块，标题右侧一个总开关。
 *
 * 顺序 = 面板顺序，也是"从影响大到底噪"的顺序：AO → 阴影 → 辉光 → 雾 → 景深 → 调色 → 分辨率。
 *
 * `toggle` 的两种形态都由库自己定义，调用者不用猜"哪个参数代表这一节开着"：
 * - bool：`bloomOn` / `fogOn` / `dofOn` / `gradeOn`，off = false；
 * - 强度：`aoStrength` / `shadowLights`，off = 0（0 就是"这趟 pass 不跑"）。
 *   强度型关掉只写 0、不备份原值 —— 库不做"关掉再打开恢复原样"的记忆，那是调用者的事。
 * - 分辨率与抗锯齿没有"整体关掉"这回事（画面总得渲），所以不给 toggle。
 */
const RENDER_SECTIONS: ParamSection[] = [
  { key: 'ao', label: '环境光遮蔽', toggle: { key: 'pipeline.aoStrength', off: 0 } },
  { key: 'shadow', label: '阴影', toggle: { key: 'quality.shadowLights', off: 0 } },
  { key: 'bloom', label: '辉光', toggle: { key: 'pipeline.bloomOn', off: false } },
  { key: 'fog', label: '雾与光轴', toggle: { key: 'pipeline.fogOn', off: false } },
  { key: 'dof', label: '景深', toggle: { key: 'pipeline.dofOn', off: false } },
  { key: 'grade', label: '调色', toggle: { key: 'pipeline.gradeOn', off: false } },
  { key: 'res', label: '分辨率与抗锯齿' },
];

export function describeRenderer(
  current: PipelineParams = DEFAULT_PIPELINE,
  currentQuality: QualityParams = DEFAULT_QUALITY,
  animations: Record<string, DescribeAnimation[]> = {},
): DescribeResult {
  const bases = [...new Set([
    ...Object.keys(BASES),
    ...Object.keys(BASE_ALIASES).filter(n => resolveBase(n) !== null),
  ])];
  const r = (k: keyof QualityParams) => QUALITY_RANGES[k];
  const q = currentQuality;

  const params: ParamSchema[] = [
    /* 每个参数都挂在自己的**大项**上（`section`），顺序在这里定义。
       `group` 仍是数据来源（管线 / 画质 / setPipeline / setQuality 的归属），
       和"面板上归到哪一节"是两件事：管线这一筐里同时住着 AO、辉光、雾、景深。 */
    {
      key: 'pipeline.aoStrength', label: 'AO 强度', group: '管线', type: 'float',
      section: 'ao',
      def: current.aoStrength, min: 0, max: 6, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
      note: '正值之间即时；0 ↔ 正值会摘/挂 AO pass（这一节的整体开关也是它）',
    },
    {
      key: 'pipeline.aoRadius', label: 'AO 半径', group: '管线', type: 'float',
      section: 'ao',
      def: current.aoRadius, min: 0.05, max: 2, step: 0.01, unit: 'm',
      scope: 'render', affects: 'uniform', cost: 'cheap', requires: ['pipeline.aoStrength'],
    },
    {
      key: 'pipeline.aoScale', label: 'AO 缓冲比例', group: '管线', type: 'float',
      section: 'ao',
      def: current.aoScale, min: 0.25, max: 1, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
      requires: ['pipeline.aoStrength'],
    },

    {
      key: 'quality.shadowLights', label: '投影灯预算', group: '画质', type: 'int',
      section: 'shadow',
      def: q.shadowLights, min: r('shadowLights')[0], max: r('shadowLights')[1], step: 1,
      scope: 'render', affects: 'uniform', cost: 'expensive',
      note: '每盏投影灯 = 一趟全场景 pass。超出预算的灯会关掉 castShadow；0 = 整节关闭',
    },
    {
      key: 'quality.shadowSize', label: '阴影贴图上限', group: '画质', type: 'int',
      section: 'shadow',
      def: q.shadowSize, min: r('shadowSize')[0], max: r('shadowSize')[1], step: 512,
      options: ['256', '512', '1024', '2048', '4096'],
      scope: 'render', affects: 'uniform', cost: 'medium',
      requires: ['quality.shadowLights'],
      note: '方向光用这个值（升降都生效），聚光只做上限（≤1024）；向下取 2 的幂。'
        + '2048→4096 只在影子边缘有像素级差别，代价是 4 倍显存',
    },
    {
      key: 'quality.shadowDistance', label: '投影距离', group: '画质', type: 'float',
      section: 'shadow',
      def: q.shadowDistance, min: r('shadowDistance')[0], max: r('shadowDistance')[1], step: 1,
      unit: 'm', scope: 'render', affects: 'uniform', cost: 'cheap',
      requires: ['quality.shadowLights'],
      note: '0 = 不限。按相机距离逐帧判，拖完不重算场景',
    },
    {
      key: 'quality.castShadowMinHeight', label: '投影最小高度', group: '画质', type: 'float',
      section: 'shadow',
      def: q.castShadowMinHeight, min: r('castShadowMinHeight')[0], max: r('castShadowMinHeight')[1],
      step: 0.05, unit: 'm', scope: 'render', affects: 'uniform', cost: 'cheap',
      requires: ['quality.shadowLights'],
      note: '低于这个高度的物件不投影（小摆件的影子看不见，却要跑顶点）',
    },
    {
      key: 'quality.shadowUpdateHz', label: '阴影更新频率', group: '画质', type: 'float',
      section: 'shadow',
      def: q.shadowUpdateHz, min: r('shadowUpdateHz')[0], max: r('shadowUpdateHz')[1], step: 1,
      unit: 'Hz', scope: 'render', affects: 'uniform', cost: 'cheap',
      requires: ['quality.shadowLights'],
      note: '0 = 每帧。动画/拖动期间降到 15 几乎看不出差别，成本只剩 1/4',
    },

    {
      key: 'pipeline.bloomOn', label: '辉光', group: '管线', type: 'bool',
      section: 'bloom',
      def: current.bloomOn, scope: 'render', affects: 'regroup', cost: 'medium',
    },
    {
      key: 'pipeline.bloom', label: '强度 / 半径 / 阈值', group: '管线', type: 'vec3',
      section: 'bloom',
      def: [...current.bloom], scope: 'render', affects: 'uniform', cost: 'cheap',
      requires: ['pipeline.bloomOn'],
    },
    {
      key: 'pipeline.bloomScale', label: '起始缓冲比例', group: '管线', type: 'float',
      section: 'bloom',
      def: current.bloomScale, min: 0.25, max: 1, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
      requires: ['pipeline.bloomOn'],
    },

    {
      key: 'pipeline.fogOn', label: '雾与光轴', group: '管线', type: 'bool',
      section: 'fog',
      def: current.fogOn, scope: 'render', affects: 'regroup', cost: 'medium',
      note: 'IR 的 atmosphere.fog.density=0 时也会自动摘掉',
    },
    {
      key: 'pipeline.fogScale', label: '雾缓冲比例', group: '管线', type: 'float',
      section: 'fog',
      def: current.fogScale, min: 0.1, max: 1, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
      requires: ['pipeline.fogOn'],
    },

    {
      key: 'pipeline.dofOn', label: '景深', group: '管线', type: 'bool',
      section: 'dof',
      def: current.dofOn, scope: 'render', affects: 'uniform', cost: 'cheap',
    },
    {
      key: 'pipeline.dofAperture', label: '光圈', group: '管线', type: 'float',
      section: 'dof',
      def: current.dofAperture, min: 0, max: 8, step: 0.1,
      scope: 'render', affects: 'uniform', cost: 'cheap', requires: ['pipeline.dofOn'],
    },
    {
      key: 'pipeline.dofMaxCoC', label: '最大弥散圆', group: '管线', type: 'float',
      section: 'dof',
      def: current.dofMaxCoC, min: 0, max: 24, step: 0.5, unit: 'px',
      scope: 'render', affects: 'uniform', cost: 'cheap', requires: ['pipeline.dofOn'],
    },
    {
      key: 'pipeline.dofFocus', label: '对焦距离', group: '管线', type: 'enum',
      section: 'dof',
      def: current.dofFocus === 'auto' ? 'auto' : String(current.dofFocus),
      options: ['auto'], unit: 'm', scope: 'render', affects: 'uniform', cost: 'cheap',
      requires: ['pipeline.dofOn'],
      note: "填 'auto' 或米数；米数由调用者按 controls.target 算",
    },

    {
      key: 'pipeline.gradeOn', label: '调色', group: '管线', type: 'bool',
      section: 'grade',
      def: current.gradeOn, scope: 'render', affects: 'uniform', cost: 'cheap',
    },

    {
      key: 'quality.dprCap', label: '像素比上限', group: '画质', type: 'float',
      section: 'res',
      def: q.dprCap, min: r('dprCap')[0], max: r('dprCap')[1], step: 0.25,
      scope: 'render', affects: 'uniform', cost: 'medium',
      note: '0 = 不设限。高分屏上这是填充率的第一杀手（2 → 4 倍像素）',
    },
    {
      key: 'pipeline.msaa', label: 'MSAA', group: '管线', type: 'int',
      section: 'res',
      def: current.msaa, min: 0, max: 4, step: 2, options: ['0', '2', '4'],
      scope: 'render', affects: 'regroup', cost: 'expensive',
      note: 'composer 主缓冲的采样数；改它要重建 render target（不是 renderer 的 antialias，那个创建后改不了）',
    },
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
    ranges: def.ranges.map((r) => [...r] as [number, number, number]),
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
    sections: RENDER_SECTIONS,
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
  };
}
