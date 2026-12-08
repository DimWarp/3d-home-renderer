/**
 * 内建材质的可调参数面 —— **唯一权威是 `docs/architecture.md` §8.8 的表格**
 * （六类基底 × 29 项，第二列到第八列是「有/无」矩阵）。
 *
 * 这份文件只做三件事：
 *   1. 把表格搬成数据（`MATERIAL_PARAM_DEFS`），每项带类别矩阵；
 *   2. 按基底类别裁剪（`materialParamsFor`），所以调用者的面板天然只出现
 *      这类基底真有的滑杆 —— 织物没有清漆、金属没有柔光、透明没有贴图旋转；
 *   3. 给出与 IR 字段的对应（`ir` 字段），patch / setScene 用的是同一个名字。
 *
 * **不要**在这里加"每个基底自己的四个旋钮"（年轮数 / 扭曲 / 导管孔…）：
 * 那套是 legacy 做这批料时的工艺参数，已收进基底内部（`bases.ts` 的 params），
 * 对外只留表格上的 29 项。
 */
import type { MaterialCategory, BaseDef } from './surface/bases.js';

export interface MaterialParamDef {
  /** describe() 里的 key（带 IR 路径），UI 直接用它作稳定 id */
  key: string;
  /** IR / patch 用的字段名（不含 material. 前缀） */
  ir: string;
  label: string;
  group: string;
  type: 'float' | 'color' | 'enum' | 'bool';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: string[];
  /** 下拉值的中文显示名（`options` 保持英文 id，存盘/patch 用） */
  optionLabels?: Record<string, string>;
  /**
   * uniform = 只写 uniform / 材质属性，不重建、不重编译；
   * recompile = 跨 0 或改变 three 的宏（USE_CLEARCOAT / USE_SHEEN / …），要重编译
   */
  affects: 'uniform' | 'recompile';
  cost: 'cheap' | 'medium' | 'expensive';
  note?: string;
  /** 表格里的「有/无」：哪些类别暴露这一项 */
  categories: MaterialCategory[];
}

const ALL: MaterialCategory[] = ['wood', 'stone', 'metal', 'fabric', 'paint', 'transparent'];

/**
 * 纹样层（§8.8 `overlayTexture*`）的**逐项**参数面，按纹样种类各一份
 * —— 对应 legacy 材质面板里的「纹 · xx」那一组滑杆。
 *
 * 为什么按种类给而不是全塞一张表：这四种纹样的"物理量"根本不是一回事。
 * 板条要板长/板宽/错缝规则，方砖只有砖边，条纹只有条带宽，方格只有一个边长；
 * 全塞进去的话面板上会挂着四五个跟当前图案无关的滑杆，拖了没反应，
 * 和"面板坏了"长得一模一样（legacy 的注释里也专门写过这条）。
 *
 * `def` 是该种类的**出厂值**，和 `materials/pattern.ts` 的 `OVERLAY_DEFAULT` 同一套数；
 * 单测会盯住两边一致。工厂值放在这里而不是 pattern.ts，是因为 UI 需要"没调过时显示什么"。
 */
export const OVERLAY_PARAMS: Record<string, MaterialParamSchema[]> = (() => {
  const base = (
    key: string, ir: string, label: string,
    def: number | string | boolean, extra: Partial<MaterialParamSchema> = {},
  ): MaterialParamSchema => ({
    key, ir, label, group: '纹样', def, affects: 'uniform', cost: 'cheap',
    scope: 'material', type: 'float', ...extra,
  });
  const seam = (def: number): MaterialParamSchema => base(
    'material.overlay.seam', 'overlaySeam', '缝宽', def,
    { type: 'float', min: 0.001, max: 0.03, step: 0.0005, unit: 'm' },
  );
  const depth = (def: number): MaterialParamSchema => base(
    'material.overlay.depth', 'overlayDepth', '缝深', def,
    { type: 'float', min: 0, max: 1, step: 0.01 },
  );
  const tint = (def: number, label: string): MaterialParamSchema => base(
    'material.overlay.tint', 'overlayTint', label, def,
    { type: 'float', min: 0, max: 0.5, step: 0.01 },
  );
  const color = (def: string, label = '缝色'): MaterialParamSchema => base(
    'material.overlay.color', 'overlayColor', label, def, { type: 'color' },
  );
  /* 每格姿态：**一个下拉、三选一**，缺省「无」。
     以前是三个独立勾选，但它们是同一件事的互斥取值（一格只能有一种姿态）；
     下拉天然表达"互斥"，也不会出现"镜像 + 随机转向同时勾着"这种没定义的状态。
     每种纹样只列自己支持的那几个值 —— 板条目前只有镜像，方砖多两个 90° 转向。 */
  const pose = (
    options: string[], labels: Record<string, string>,
  ): MaterialParamSchema => base(
    'material.overlay.pose', 'overlayPose', '每格姿态', 'none',
    {
      type: 'enum', options, optionLabels: labels,
      note: options.length > 2
        ? '三选一（互斥）：只改变砖面纹理的采样方向，缝位置不变'
        : '只改变板面纹理的采样方向，缝位置不变',
    },
  );
  return {
    /* 板条：板长 / 板宽 / 缝 / 色差 / 错缝规则 */
    plank: [
      base('material.overlay.length', 'overlayLength', '板长', 1.9,
        { type: 'float', min: 0.3, max: 3, step: 0.01, unit: 'm' }),
      base('material.overlay.width', 'overlayWidth', '板宽', 0.4,
        { type: 'float', min: 0.05, max: 0.6, step: 0.005, unit: 'm' }),
      seam(0.0055), depth(0.58), color('#2a1a0e'), tint(0.12, '每块色差'),
      base('material.overlay.stagger', 'overlayStagger', '错位方式', 'random',
        {
          type: 'enum', options: ['random', 'rows'],
          optionLabels: { random: '随机', rows: '规则' },
          note: '随机 = 每行各自取 0~1 个板长；规则 = 每 N 行循环错开 D 个板长',
        }),
      base('material.overlay.rows', 'overlayRows', '错位行数', 2,
        { type: 'float', min: 1, max: 8, step: 1, unit: '行' }),
      base('material.overlay.dist', 'overlayDist', '错位距离', 1,
        { type: 'float', min: 0, max: 1, step: 0.02, unit: '板长' }),
      /* 窄条转 90° 尺寸不守恒，所以板条只有镜像（legacy 同：mir=1, rot4 无）；
         以后要加"每行交替转 180°"这类，往这个下拉里加值即可，数据结构不用动。 */
      pose(['none', 'mirror'], { none: '无', mirror: '随机镜像' }),
    ],
    /* 方砖：只有砖边（正方形）+ 缝 + 色差 */
    tile: [
      base('material.overlay.length', 'overlayLength', '砖边', 0.6,
        { type: 'float', min: 0.2, max: 1.6, step: 0.01, unit: 'm' }),
      seam(0.006), depth(0.55), color('#4a453e'), tint(0.1, '每块色差'),
      /* 方砖是正方形，三种姿态都成立（互斥，一个下拉选一种）：
         无 / 随机镜像 / 随机旋转 / 棋盘格错位旋转。 */
      pose(
        ['none', 'mirror', 'rotate4', 'tileRotate'],
        { none: '无', mirror: '随机镜像', rotate4: '随机旋转', tileRotate: '棋盘格错位旋转' },
      ),
    ],
    /* 人字拼：板长 + 板宽（长宽取整数比，否则铺不满；shader 按四舍五入取整） */
    herringbone: [
      base('material.overlay.length', 'overlayLength', '板长', 0.6,
        {
          type: 'float', min: 0.2, max: 2.4, step: 0.01, unit: 'm',
          note: '长宽必须成整数比（人字拼只对整数比的长方形成立）；不是整数时按四舍五入取整',
        }),
      base('material.overlay.width', 'overlayWidth', '板宽', 0.12,
        { type: 'float', min: 0.04, max: 0.4, step: 0.005, unit: 'm' }),
      /* 只给"干净的缝"：没有每块色差（人字拼的板本来就靠方向区分，再叠深浅
         色块会显得脏；需要做旧/拼色的调用者可以显式写 overlay.tint）。
         姿态只有「跟随旋转」：隔一块沿板长方向把基底（颜色/法线/整体凹凸）
         转 90°，木纹方向跟着拼条走。 */
      pose(
        ['none', 'followRotate', 'followRotate90'],
        { none: '无', followRotate: '跟随旋转', followRotate90: '跟随旋转 90°' },
      ),
      seam(0.002), depth(0.4), color('#2a1a0e'),
    ],
    /* 条纹：条带宽 + 线宽 + 明暗差 */
    stripe: [
      base('material.overlay.band', 'overlayBand', '条带宽', 0.16,
        { type: 'float', min: 0.03, max: 0.8, step: 0.005, unit: 'm' }),
      seam(0.07), depth(0.1), color('#6b5f4e'), tint(0, '明暗差'),
    ],
    /* 方格：边长（正方形）+ 缝 + 棋盘色差 */
    checker: [
      base('material.overlay.length', 'overlayLength', '方格边长', 0.45,
        { type: 'float', min: 0.1, max: 1.2, step: 0.01, unit: 'm' }),
      seam(0.008), depth(0.22), color('#3f3a33'), tint(0.22, '棋盘色差'),
    ],
  };
})();
const NON_TRANSPARENT: MaterialCategory[] = ['wood', 'stone', 'metal', 'fabric', 'paint'];
const NON_FABRIC: MaterialCategory[] = ['wood', 'stone', 'metal', 'paint'];

/**
 * 29 项，顺序与表格一致。`generic` 是兜底基底，按"涂料"这一类给参数
 * （它就是"没有专属结构的平涂"）。
 */
export const MATERIAL_PARAM_DEFS: MaterialParamDef[] = [
  {
    key: 'material.color', ir: 'color', label: '基础颜色', group: '基础', type: 'color',
    affects: 'uniform', cost: 'cheap', categories: ALL,
  },
  {
    key: 'material.metalness', ir: 'metalness', label: '金属度', group: '基础', type: 'float',
    min: 0, max: 1, step: 0.01, affects: 'uniform', cost: 'cheap', categories: ['metal'],
    note: '物理上只有 0 和 1 正确，中间值是过渡/脏旧',
  },
  {
    key: 'material.roughness', ir: 'roughness', label: '粗糙度', group: '基础', type: 'float',
    min: 0, max: 1, step: 0.01, affects: 'uniform', cost: 'cheap', categories: ALL,
  },
  {
    key: 'material.emissive.intensity', ir: 'emissive.intensity', label: '自发光强度', group: '自发光',
    type: 'float', min: 0, max: 10, step: 0.01, affects: 'uniform', cost: 'cheap',
    categories: ['metal', 'paint', 'transparent'],
    note: '>1 只在辉光打开时有意义（中间缓冲是 HalfFloat，截不断）',
  },
  {
    key: 'material.emissive.color', ir: 'emissive.color', label: '自发光色', group: '自发光',
    type: 'color', affects: 'uniform', cost: 'cheap', categories: ['metal', 'paint', 'transparent'],
  },
  {
    key: 'material.texture.scale', ir: 'textureScale', label: '贴图缩放', group: '贴图',
    type: 'float', min: 0, max: 4, step: 0.01, affects: 'uniform', cost: 'medium',
    categories: NON_TRANSPARENT,
    note: '乘在 texture.size（米制）之上；第一次改会克隆一张 Texture 共享 source',
  },
  {
    key: 'material.texture.rotation', ir: 'textureRotation', label: '贴图旋转', group: '贴图',
    type: 'float', min: 0, max: 360, step: 1, unit: 'deg', affects: 'uniform', cost: 'medium',
    categories: NON_TRANSPARENT,
  },
  {
    key: 'material.normal.scale', ir: 'normalScale', label: '法线贴图强度', group: '贴图',
    type: 'float', min: 0, max: 4, step: 0.01, affects: 'uniform', cost: 'cheap',
    categories: NON_TRANSPARENT,
  },
  {
    key: 'material.unevenness.scale', ir: 'unevennessScale', label: '整体凹凸缩放', group: '整体凹凸',
    type: 'float', min: 0, max: 4, step: 0.01, affects: 'uniform', cost: 'cheap', categories: NON_FABRIC,
    note: '乘在世界空间噪声的频率上（木 30/m、其它 24/m，见 bases.ts 的 detailPreset）',
  },
  {
    /* 原来是 0~360° 滑杆，现在只留 0° / 90°：这一层只用来把木纹的丝状方向转过来
       （噪声体转 37° 还是噪声，中间角度没有任何物理含义）。 */
    key: 'material.unevenness.rotate90', ir: 'unevennessRotate90', label: '整体凹凸旋转 90°',
    group: '整体凹凸', type: 'bool', affects: 'uniform', cost: 'cheap', categories: NON_FABRIC,
    note: '绕竖直轴把噪声体转 90°（木纹的丝状方向随之换向）；地上、墙上都成立',
  },
  {
    key: 'material.unevenness.amount', ir: 'unevennessAmount', label: '整体凹凸强度', group: '整体凹凸',
    type: 'float', min: 0, max: 4, step: 0.01, affects: 'uniform', cost: 'cheap', categories: NON_FABRIC,
    note: '倍率：1 = 该类别出厂的强度（木 .16 / 其它 .12）',
  },
  {
    /* 面板上这一组已经叫「纹样」了，标签再写"纹样贴图叠加层"会折成三行；
       下拉本身显示的就是"板条/方砖"，叫「叠加层」够清楚，也和 §8.8 的字段名对得上 */
    key: 'material.overlay.texture', ir: 'overlayTexture', label: '叠加层', group: '纹样',
    type: 'enum', options: ['none', 'stripe', 'checker', 'plank', 'tile', 'herringbone'],
    optionLabels: {
      none: '无', plank: '板条', tile: '方砖', stripe: '条纹',
      checker: '方格', herringbone: '人字拼',
    },
    affects: 'uniform', cost: 'cheap', categories: ALL,
    note: '整层常驻（uPatAmt=0 时不生效），所以换纹样只写 uniform、不重编译',
  },
  {
    /* 取代原来的「纹样缩放」（已固定 1.0）：格子现在按米直接给
       （板长/板宽/砖边/条带宽），"整体放大"就没有意义了；
       需要换方向的场景（板条横向 ↔ 纵向）缺的是一个 90° 开关。 */
    key: 'material.overlay.rotate', ir: 'overlayRotate', label: '旋转 90°', group: '纹样',
    type: 'bool', affects: 'uniform', cost: 'cheap', categories: ALL,
    note: '只转纹样（拼缝 / 板条方向），不转基底纹理',
  },
  {
    key: 'material.overlay.strength', ir: 'overlayStrength', label: '纹样强度', group: '纹样',
    type: 'float', min: 0, max: 100, step: 1, unit: '%', affects: 'uniform', cost: 'cheap', categories: ALL,
  },
  {
    key: 'material.clearcoat', ir: 'clearcoat', label: '清漆', group: '清漆', type: 'float',
    min: 0, max: 1, step: 0.01, affects: 'recompile', cost: 'medium', categories: NON_FABRIC,
    note: '0 ↔ 正值要重编译（USE_CLEARCOAT）；正值之间只写属性',
  },
  {
    key: 'material.clearcoatRoughness', ir: 'clearcoatRoughness', label: '清漆粗糙度', group: '清漆',
    type: 'float', min: 0, max: 1, step: 0.01, affects: 'uniform', cost: 'cheap', categories: NON_FABRIC,
  },
  {
    key: 'material.transmission', ir: 'transmission', label: '透明度（真折射）', group: '透明',
    type: 'float', min: 0, max: 1, step: 0.01, affects: 'recompile', cost: 'expensive',
    categories: ['transparent'],
    note: 'opt-in：开了才走 three 的 transmission（+1 遍全场景、无彩色阴影）。默认玻璃走程序化 base:glass',
  },
  {
    key: 'material.thickness', ir: 'thickness', label: '透明厚度', group: '透明', type: 'float',
    min: 0, max: 10, step: 0.01, unit: 'm', affects: 'uniform', cost: 'cheap',
    categories: ['transparent'], note: '只在 transmission>0 时有用',
  },
  {
    key: 'material.attenuationColor', ir: 'attenuationColor', label: '透光颜色', group: '透明',
    type: 'color', affects: 'uniform', cost: 'cheap', categories: ['transparent'],
  },
  {
    key: 'material.ior', ir: 'ior', label: '折射率', group: '透明', type: 'float',
    min: 0, max: 2.5, step: 0.01, affects: 'uniform', cost: 'cheap', categories: ['transparent'],
  },
  {
    key: 'material.blockLight', ir: 'blockLight', label: '阻挡光源', group: '透明', type: 'bool',
    affects: 'uniform', cost: 'cheap', categories: ['transparent'],
    note: '勾上后玻璃在阴影贴图里按不透明遮挡体渲染：投影灯的直射光穿不过去，相机仍能看穿。'
      + '半球光 / 环境光 / 没开投影的灯挡不住；阴影是实心的，不是半透明',
  },
  {
    key: 'material.sheen', ir: 'sheen', label: '柔光', group: '柔光', type: 'float',
    min: 0, max: 1, step: 0.01, affects: 'recompile', cost: 'medium', categories: ['wood', 'fabric'],
    note: '0 ↔ 正值要重编译（USE_SHEEN）',
  },
  {
    key: 'material.sheenColor', ir: 'sheenColor', label: '柔光颜色', group: '柔光', type: 'color',
    affects: 'uniform', cost: 'cheap', categories: ['wood', 'fabric'],
  },
  {
    key: 'material.sheenRoughness', ir: 'sheenRoughness', label: '柔光粗糙度', group: '柔光',
    type: 'float', min: 0, max: 1, step: 0.01, affects: 'uniform', cost: 'cheap',
    categories: ['wood', 'fabric'],
  },
  {
    key: 'material.anisotropy', ir: 'anisotropy', label: '各向异性', group: '各向异性', type: 'float',
    min: 0, max: 1, step: 0.01, affects: 'recompile', cost: 'medium', categories: ['metal'],
    note: '0 ↔ 正值要重编译（USE_ANISOTROPY）',
  },
  {
    key: 'material.anisotropyRotation', ir: 'anisotropyRotation', label: '各向异性旋转', group: '各向异性',
    type: 'float', min: 0, max: 360, step: 1, unit: 'deg', affects: 'uniform', cost: 'cheap',
    categories: ['metal'],
  },
  {
    key: 'material.specularIntensity', ir: 'specularIntensity', label: '镜面反射', group: '镜面',
    type: 'float', min: 0, max: 1, step: 0.01, affects: 'recompile', cost: 'medium',
    categories: ['wood', 'stone', 'fabric', 'paint', 'transparent'],
    note: '≠1 时 three 会开 USE_SPECULAR（重编译）',
  },
  {
    key: 'material.specularColor', ir: 'specularColor', label: '镜面反射颜色', group: '镜面',
    type: 'color', affects: 'recompile', cost: 'medium',
    categories: ['wood', 'stone', 'fabric', 'paint', 'transparent'],
  },
];

/**
 * **没有程序化层**的材质能调什么（IR 里没写 `base`、写的就是兜底的 `generic`、
 * 或者干脆是 GLB 原材质那种纯数据描述符）。
 *
 * 这类材质在库里的实物是"一条平色 PBR"（`createMaterial` 对 `base:'generic'`
 * 不注入任何 shader，零成本）。所以下面这些一律**不存在**，不能放给调用者：
 *   · 纹样层（`overlayTexture*`）—— 没有 `uPat*` 那组 uniform，选了也写不进去；
 *   · 整体凹凸（`unevenness*`）—— 世界空间噪声层只有 `bump.amount>0` 才建；
 *   · 清漆 / 柔光 / 各向异性 / 镜面 / 透射 —— 材质是 `MeshStandardMaterial`。
 * 能用的只有：颜色、粗糙度、金属度、自发光、贴图层（缩放/旋转）与法线强度 ——
 * 这些要么是 material 属性、要么是贴图属性。
 *
 * 以前 `generic` 按「涂料」一类露出了全套 29 项，点了没有任何反应也没有告警
 * （`patch` 只对"有基底"的材质生效）—— 面板看起来是坏的，其实是那一层压根没有。
 * 想要纹样的门/墙，把槽位换成真正的基底（涂料/木/石…）。
 * 表格上的 29 项仍然只描述六类基底；`generic` 本来就不在那六类里。
 */
const FILE_ONLY = new Set([
  'color', 'metalness', 'roughness',
  'emissive.intensity', 'emissive.color',
  'textureScale', 'textureRotation', 'normalScale',
]);

/** 无基底材质的出厂值（三种状态：材质属性原值 / 贴图倍率 / 自发光黑） */
const fileDefault = (ir: string): unknown =>
  ir === 'roughness' ? 1 : ir === 'metalness' ? 0
    : ir === 'textureScale' ? 1 : ir === 'textureRotation' ? 0
    : ir === 'normalScale' ? 1 : ir === 'color' ? '#cccccc'
    : ir === 'emissive.color' ? '#000000' : 0;

function flatParams(def: BaseDef | null): MaterialParamSchema[] {
  return MATERIAL_PARAM_DEFS
    .filter((p) => FILE_ONLY.has(p.ir))
    .map((p) => {
      const out: MaterialParamSchema = {
        key: p.key,
        ir: p.ir,
        label: p.label,
        group: p.group,
        type: p.type,
        def: def ? defaultValue(p.ir, def) : fileDefault(p.ir),
        affects: p.affects,
        cost: p.cost,
        scope: 'material',
      };
      if (p.min !== undefined) out.min = p.min;
      if (p.max !== undefined) out.max = p.max;
      if (p.step !== undefined) out.step = p.step;
      if (p.unit !== undefined) out.unit = p.unit;
      if (p.options !== undefined) out.options = [...p.options];
      if (p.optionLabels !== undefined) out.optionLabels = { ...p.optionLabels };
      if (p.note !== undefined) out.note = p.note;
      return out;
    });
}

export const FILE_MATERIAL_PARAMS: MaterialParamSchema[] = flatParams(null);

/** 兜底类别按涂料给（generic 就是"没有专属结构的平涂"）。
 *  对外的 `describe().baseCategory` 也从这里取，别在别处再写一遍这个映射。 */
export const categoryOf = (def: BaseDef): MaterialCategory =>
  def.category === 'generic' ? 'paint' : def.category;

export interface MaterialParamSchema {
  key: string;
  ir: string;
  label: string;
  group: string;
  type: 'float' | 'color' | 'enum' | 'bool';
  def: unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: string[];
  /** 下拉值的中文显示名（`options` 保持英文 id，存盘/patch 用） */
  optionLabels?: Record<string, string>;
  affects: 'uniform' | 'recompile';
  cost: 'cheap' | 'medium' | 'expensive';
  note?: string;
  scope: 'material';
}

/** 某个基底的缺省值：表上有、这个料出厂就是那样的项 */
function defaultValue(ir: string, def: BaseDef): unknown {
  switch (ir) {
    case 'color': return def.colors[0] ?? '#ffffff';
    case 'metalness': return def.metalness ?? 0;
    case 'roughness': return def.roughness ?? 0.6;
    case 'emissive.intensity': return 0;
    case 'emissive.color': return '#000000';
    case 'textureScale': return 1;
    case 'textureRotation': return 0;
    case 'normalScale': return 1;
    case 'unevennessScale': return 1;
    case 'unevennessRotate90': return false;
    case 'unevennessAmount': return 1;
    case 'overlayTexture': return 'none';
    case 'overlayRotate': return false;
    case 'overlayStrength': return 100;
    case 'clearcoat': return def.clearcoat ?? 0;
    case 'clearcoatRoughness': return 0.3;
    case 'transmission': return 0;
    case 'thickness': return 0;
    case 'attenuationColor': return '#ffffff';
    case 'ior': return 1.5;
    case 'blockLight': return false;
    case 'sheen': return def.sheen ?? 0;
    case 'sheenColor': return def.sheenColor ?? '#ffffff';
    case 'sheenRoughness': return 0.5;
    case 'anisotropy': return 0;
    case 'anisotropyRotation': return 0;
    case 'specularIntensity': return 1;
    case 'specularColor': return '#ffffff';
    default: return 0;
  }
}

/** 按基底类别裁剪后的参数面：调用者的材质编辑器直接用它生成控件 */
export function materialParamsFor(def: BaseDef): MaterialParamSchema[] {
  /* 兜底基底没有程序化层（见 FILE_ONLY 上的注释）：给它的不是"第六类"，
     而是与文件材质同一份"平色 PBR 能调什么"的清单。 */
  if (def.category === 'generic') return flatParams(def);
  const cat = categoryOf(def);
  return MATERIAL_PARAM_DEFS
    .filter((p) => p.categories.includes(cat))
    .map((p) => {
      const out: MaterialParamSchema = {
        key: p.key,
        ir: p.ir,
        label: p.label,
        group: p.group,
        type: p.type,
        def: defaultValue(p.ir, def),
        affects: p.affects,
        cost: p.cost,
        scope: 'material',
      };
      if (p.min !== undefined) out.min = p.min;
      if (p.max !== undefined) out.max = p.max;
      if (p.step !== undefined) out.step = p.step;
      if (p.unit !== undefined) out.unit = p.unit;
      if (p.options !== undefined) out.options = [...p.options];
      if (p.optionLabels !== undefined) out.optionLabels = { ...p.optionLabels };
      if (p.note !== undefined) out.note = p.note;
      return out;
    });
}

/** 给文档/测试用：矩阵本体（key → 类别列表） */
export function materialParamMatrix(): Record<string, MaterialCategory[]> {
  const out: Record<string, MaterialCategory[]> = {};
  for (const p of MATERIAL_PARAM_DEFS) out[p.ir] = [...p.categories];
  return out;
}
