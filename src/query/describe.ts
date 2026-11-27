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
import { BASES, BASE_ALIASES, resolveBase, type BaseDef } from '../materials/surface/bases.js';

export type ParamScope = 'material' | 'instance' | 'overlay' | 'render' | 'scene';
export type ParamAffects = 'uniform' | 'regroup' | 'geometry' | 'recompile';
export type ParamType = 'float' | 'int' | 'bool' | 'vec2' | 'vec3' | 'enum' | 'color' | 'texture';

export interface ParamSchema {
  key: string;
  label: string;
  group: string;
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

export interface DescribeResult {
  version: 1;
  capabilities: Record<string, 0 | 1>;
  params: ParamSchema[];
  /** 可写进 IR.material.base 的名字（含别名） */
  bases: string[];
  /** 每个基底的默认值与参数语义：调用者据此生成材质编辑器，不用自己抄一份 */
  baseParams: Record<string, BaseParams>;
}

export interface BaseParams {
  size: [number, number];
  colors: string[];
  params: number[];
  bump: number;
  labels: string[];
  ranges: [number, number, number][];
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
  /* 库自建上下文时 antialias:false；注入 renderer 时由调用者决定 */
  msaa: 0,
  instancing: 0,
  sheen: 0,
  clearcoat: 0,
  triplanar: 0,
  glass: 0,
};

/** IR 材质层还没做运行时 patch；这些项先列出来给 UI 预留分组，不冒充可拖滑杆 */
function materialParams(bases: string[]): ParamSchema[] {
  return [
    {
      key: 'material.base', label: '材质基底', group: '材质', type: 'enum',
      def: 'generic', options: bases, scope: 'material', affects: 'recompile', cost: 'medium',
      note: "用 patch({op:'materials'}) 换槽位材质；换基底会新建材质实例（着色器有缓存）",
    },
    {
      key: 'material.surface.size', label: '一块料多大', group: '材质', type: 'vec2',
      def: [1, 1], unit: 'm', scope: 'material', affects: 'recompile', cost: 'medium',
      note: '改变铺贴密度，纹理相位会整体重排',
    },
    {
      key: 'material.bump.amount', label: '表面颗粒强度', group: '材质', type: 'float',
      def: 0, min: 0, max: 1, step: 0.01, scope: 'material', affects: 'recompile', cost: 'medium',
      note: 'IR 里是 material.bump.amount；改完需 setScene',
    },
    {
      key: 'material.pattern.seam', label: '拼缝宽度', group: '叠加层', type: 'float',
      def: 0, min: 0, max: 0.02, step: 0.0005, unit: 'm', scope: 'overlay',
      affects: 'uniform', cost: 'cheap',
      note: "patch({op:'materialParams', params:{seam}})：只写 uPatP.z，即时生效",
    },
  ];
}

export function describeRenderer(current: PipelineParams = DEFAULT_PIPELINE): DescribeResult {
  const bases = [...new Set([
    ...Object.keys(BASES),
    ...Object.keys(BASE_ALIASES).filter(n => resolveBase(n) !== null),
  ])];

  const params: ParamSchema[] = [
    /* ── 实时（只写 uniform，不重建） ───────────────────────────── */
    {
      key: 'pipeline.aoRadius', label: 'AO 半径', group: '管线', type: 'float',
      def: current.aoRadius, min: 0.05, max: 2, step: 0.01, unit: 'm',
      scope: 'render', affects: 'uniform', cost: 'cheap', requires: ['pipeline.aoStrength'],
    },
    {
      key: 'pipeline.dofOn', label: '景深', group: '管线', type: 'bool',
      def: current.dofOn, scope: 'render', affects: 'uniform', cost: 'cheap',
    },
    {
      key: 'pipeline.dofAperture', label: '光圈', group: '管线', type: 'float',
      def: current.dofAperture, min: 0, max: 8, step: 0.1,
      scope: 'render', affects: 'uniform', cost: 'cheap', requires: ['pipeline.dofOn'],
    },
    {
      key: 'pipeline.dofMaxCoC', label: '最大弥散圆', group: '管线', type: 'float',
      def: current.dofMaxCoC, min: 0, max: 24, step: 0.5, unit: 'px',
      scope: 'render', affects: 'uniform', cost: 'cheap', requires: ['pipeline.dofOn'],
    },
    {
      key: 'pipeline.dofFocus', label: '对焦距离', group: '管线', type: 'enum',
      def: current.dofFocus === 'auto' ? 'auto' : String(current.dofFocus),
      options: ['auto'], unit: 'm', scope: 'render', affects: 'uniform', cost: 'cheap',
      note: "填 'auto' 或米数；米数由调用者按 controls.target 算",
    },
    {
      key: 'pipeline.gradeOn', label: '调色', group: '管线', type: 'bool',
      def: current.gradeOn, scope: 'render', affects: 'uniform', cost: 'cheap',
    },
    {
      key: 'pipeline.bloom', label: '辉光：强度 / 半径 / 阈值', group: '管线', type: 'vec3',
      def: [...current.bloom], scope: 'render', affects: 'uniform', cost: 'cheap',
      requires: ['pipeline.bloomOn'],
    },

    /* ── 跨过开关/尺寸要重建 composer ──────────────────────────── */
    {
      key: 'pipeline.aoStrength', label: 'AO 强度', group: '管线', type: 'float',
      def: current.aoStrength, min: 0, max: 6, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
      note: '正值之间即时；0 ↔ 正值会摘/挂 AO pass',
    },
    {
      key: 'pipeline.bloomOn', label: '辉光开关', group: '管线', type: 'bool',
      def: current.bloomOn, scope: 'render', affects: 'regroup', cost: 'medium',
    },
    {
      key: 'pipeline.fogOn', label: '雾与光轴', group: '管线', type: 'bool',
      def: current.fogOn, scope: 'render', affects: 'regroup', cost: 'medium',
      note: 'IR 的 atmosphere.fog.density=0 时也会自动摘掉',
    },
    {
      key: 'pipeline.aoScale', label: 'AO 缓冲比例', group: '管线', type: 'float',
      def: current.aoScale, min: 0.25, max: 1, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
    },
    {
      key: 'pipeline.fogScale', label: '雾缓冲比例', group: '管线', type: 'float',
      def: current.fogScale, min: 0.1, max: 1, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
    },
    {
      key: 'pipeline.bloomScale', label: '辉光起始比例', group: '管线', type: 'float',
      def: current.bloomScale, min: 0.25, max: 1, step: 0.05,
      scope: 'render', affects: 'regroup', cost: 'medium',
    },
    ...materialParams(bases),
  ];

  const baseParams: Record<string, BaseParams> = {};
  const fromDef = (def: BaseDef): BaseParams => ({
    size: [...def.size] as [number, number],
    colors: [...def.colors],
    params: [...def.params],
    bump: def.bump,
    labels: [...def.labels],
    ranges: def.ranges.map((r) => [...r] as [number, number, number]),
  });
  for (const [name, def] of Object.entries(BASES)) baseParams[name] = fromDef(def);
  for (const alias of Object.keys(BASE_ALIASES)) {
    const def = resolveBase(alias);
    if (def) baseParams[alias] = fromDef(def);
  }

  return { version: 1, capabilities: { ...CAPABILITIES }, params, bases, baseParams };
}
