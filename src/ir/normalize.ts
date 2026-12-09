/**
 * IR 归一化：把调用者给的原始数据变成库内部可以信任的形状。
 *
 * 三条纪律：
 *   1. **不抛异常**。生产环境里调用者的数据脏是常态，坏数据降级 + 写 warnings，
 *      绝不让整个场景白屏。
 *   2. **只做一次换算**。单位与轴向在这里转掉，之后全库只见"米 + Z-up"。
 *   3. **幂等**。同一份 IR 归一化两次结果相同，方便调用者反复 setScene。
 */
import type { AnimationClip, Object3D } from 'three';
import {
  isOverlayKind, isOverlayPose, overlayPattern,
  type OverlayKind, type OverlayPose, type OverlayTuning,
} from '../materials/pattern.js';
import { resolveBase } from '../materials/surface/bases.js';
import type {
  IR, IRBackground, IRAsset, IRItem, IRLight, IRLights, IRMaterial, LengthUnit, UpAxis,
} from './types.js';

export interface Warning {
  code: string;
  path: string;
  message: string;
}

/** 资产级 clip：轨道内容归 three，库只记稳定 key 与显示元数据 */
export interface NormalizedClip {
  key: string;
  name: string;
  clip: AnimationClip;
  duration: number;
  tracks: number;
}

export interface NormalizedAsset {
  geometry: IRAsset['geometry'];
  /** 几何 → 米 + Z-up 的局部修正矩阵（列主序），构建时乘在 item 矩阵右侧 */
  fix: number[];
  unitScale: number;
  up: UpAxis;
  slots: number;
  bounds: [number[], number[]] | null;
  uvMeters: [number, number] | null;
  /** 内建材质要不要绕开资产 UV 走米制盒式投影（见 IRAsset.uv） */
  uvBox: boolean;
  normalFlipY: boolean;
  lods: IRAsset['lods'];
  clips: NormalizedClip[];
  /** 构建期统计用 */
  triangles: number;
}

export interface NormalizedPattern {
  kind: 'plank' | 'tile' | 'stripe' | 'checker' | 'herringbone';
  cell: [number, number];
  /** 规则错缝：一个周期累计错开几个板长（legacy 的 sdist，0~1） */
  offset: number;
  /** 随机错缝的幅度（0 = 走规则错缝；1 = 每行独立取满一个板长） */
  jitter: number;
  /** 规则错缝的周期行数（每 rows 行循环一次） */
  rows: number;
  seam: number;
  depth: number;
  tint: number;
  color: string | number;
  /** 整层转 90°（只转纹样，不转基底） */
  rotate: boolean;
  /** 每格姿态（互斥）：'none' | 'mirror' | 'rotate4' | 'tileRotate' */
  pose: OverlayPose;
}

/**
 * 纹样层的状态（§8.8 `overlayTexture` 那一行）——**面板/序列化读的是这一份**。
 *
 * 为什么单独存一个字段：IR 里有两条通到同一个 shader 层的路，`pattern`
 * （工艺级：cell/offset/jitter/seam/tint 全手写）和 `overlay`（产品级：一个下拉
 * + 强度 + 逐项工艺量）。面板只编辑产品级那一份，要是它只认 `overlay` 字段，
 * 老场景里写了 `pattern` 的料就会显示"无纹样"而画面明明有缝 —— 这类
 * "面板说没有、画面却有"的错位比功能缺失更难查。
 * 所以归一化时统一折成 `overlay`：有 `overlay` 用 `overlay`，没有就按
 * `pattern` 反推（kind = pattern.kind，强度 = patternAmount），两个都没有才是 null。
 */
export interface NormalizedOverlay {
  texture: 'none' | OverlayKind;
  /** 0~100，与 §8.8 的「纹样强度」同口径 */
  strength: number;
  /* ── 逐项工艺量：**只有手调过的才有这个键** ────────────────────────
     没写的项由 `overlayPattern` 按种类的出厂值补，面板据此显示"没调过"。
     全部存在这里（而不是只留在 shader uniform 里），是因为序列化要跟着走：
     "调完缝宽再存盘"必须能读回同一条缝。 */
  seam?: number;
  depth?: number;
  tint?: number;
  color?: string | number;
  length?: number;
  width?: number;
  band?: number;
  stagger?: 'random' | 'rows';
  rows?: number;
  dist?: number;
  /** 整层转 90°（默认关） */
  rotate?: boolean;
  /** 每格姿态（互斥）：'none' | 'mirror' | 'rotate4' | 'tileRotate'（默认 none） */
  pose?: OverlayPose;
}

export interface NormalizedMaterial {
  id: string;
  base: string;
  bump: { scale: number; amount: number; aspect: [number, number, number] };
  /**
   * `bump` 里哪几项是**调用者写过的**。
   *
   * 整体凹凸有类别预设（`bases.ts` 的 detailPreset：木是拉长的丝状噪声，石/金属/涂料
   * 是同一套等向砂粒，织物没有），缺省值由基底决定 —— 所以"没写"和"写了 0"必须能分开：
   * 前者落到预设，后者是真的要关掉。逐项记，是因为常见写法是只给 `scale`/`amount`，
   * 让 `aspect` 继续吃预设（木的拉长不该被一次"调细一点"顺手抹掉）。
   */
  bumpExplicit: { scale: boolean; amount: boolean; aspect: boolean };
  surface: {
    size: [number, number] | null;
    colors: (string | number)[];
    params: number[];
    seed: number;
  } | null;
  pattern: NormalizedPattern | null;
  /** 纹样层强度 0~1（§8.8 overlayStrength/100）；无纹样时 0 */
  patternAmount: number;
  /** 纹样层的产品化状态：null = 没有这一层 */
  overlay: NormalizedOverlay | null;
  /** 整体凹凸层（§8.8 unevenness*）：null = 用基底缺省 */
  unevenness: { scale: number | null; rotate90: boolean; amount: number | null };
  /** 物理属性（null = 用基底缺省 / three 缺省） */
  physical: {
    clearcoat: number | null;
    clearcoatRoughness: number | null;
    sheen: number | null;
    sheenColor: string | number | null;
    sheenRoughness: number | null;
    /** 各向异性（度 → 落库时已转弧度） */
    anisotropy: number | null;
    anisotropyRotation: number | null;
    specularIntensity: number | null;
    specularColor: string | number | null;
    transmission: number | null;
    thickness: number | null;
    attenuationColor: string | number | null;
    ior: number | null;
  };
  /** 贴图层缩放倍率与旋转（弧度） */
  texture: { scale: number; rotation: number };
  map: string | null;
  color: string | number;
  tint: 'multiply' | 'replace';
  roughness: number;
  /** 调用者是否显式写了 pbr.roughness（没有 = 用基底自己的曲线，不该被 1.0 覆盖） */
  roughnessExplicit: boolean;
  metalness: number;
  normal: { map: string; scale: number; flipY: boolean } | null;
  orm: { map: string; aoStrength: number } | null;
  ao: { map: string; strength: number } | null;
  emissive: { color: string | number; map: string | null; intensity: number };
  alpha: 'opaque' | 'mask' | 'blend';
  alphaCutoff: number;
  /** 0~1，glTF baseColorFactor[3]；只在 alpha='blend' 时生效 */
  opacity: number;
  doubleSided: boolean;
  /** 玻璃专用：true = 挡光（在阴影贴图里按不透明遮挡体渲染），见 IRMaterial.blockLight */
  blockLight: boolean;
  defaultOverlay: IRMaterial['defaultOverlay'];
}

export interface NormalizedItemAnimation {
  clips: { clip: string; on: boolean; loop: boolean }[];
  speed: number;
  /** null = 不 seek */
  time: number | null;
}

export interface NormalizedItem {
  id: string;
  asset: string;
  matrix: number[];
  pivot: [number, number, number] | null;
  materials: (string | null)[];
  overlays: NonNullable<IRItem['overlays']>;
  visible: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  dynamic: boolean;
  animationRoot: Object3D | null;
  animation: NormalizedItemAnimation;
}

export interface NormalizedLight {
  /** 稳定 id；没写 / 重复时是 null（按下标寻址） */
  id: string | null;
  type: IRLight['type'];
  color: string | number;
  intensity: number;
  dir: [number, number] | null;
  matrix: number[] | null;
  size: [number, number] | null;
  pos: [number, number, number] | null;
  /** spot = [rx, ry]，area = [rx, ry, rz]，弧度；老场景没给时为 null */
  rot: [number, number, number] | null;
  target: [number, number, number] | null;
  distance: number;
  decay: number;
  angle: number;
  penumbra: number;
  shadow: boolean;
  skyColor: string | number;
  groundColor: string | number;
}

export interface NormalizedFog {
  /** 0 = 关闭 */
  density: number;
  shaftGain: number;
  uniform: number;
  haze: string | number;
  /** null = 用场景包围盒 */
  box: [[number, number, number], [number, number, number]] | null;
  /** null = 不投影光轴 */
  aperture: {
    axis: 'x' | 'y' | 'z';
    at: number;
    rect: [number, number, number, number];
    softness: number;
  } | null;
  /** 挡光轴的轴对齐盒（最多 8 个）；空数组 = 不挡 */
  blockers: Array<[[number, number, number], [number, number, number]]>;
}

export interface NormalizedIR {
  version: 1;
  units: LengthUnit;
  up: UpAxis;
  assets: Map<string, NormalizedAsset>;
  materials: Map<string, NormalizedMaterial>;
  textures: Map<string, NonNullable<IR['textures']>[string]>;
  items: NormalizedItem[];
  lights: { slots: (NormalizedLight | null)[]; shadowFocus: [number, number, number] | null };
  env: {
    preset: string;
    intensity: number;
    rotation: number;
    exposure: number;
    background: IRBackground;
  };
  atmosphere: { fog: NormalizedFog };
  /** 用于 stats 与验收 */
  counts: { assets: number; items: number; materials: number; textures: number; triangles: number };
}

const UNIT_SCALE: Record<LengthUnit, number> = { m: 1, mm: 0.001, cm: 0.01 };
const LIGHT_TYPES = new Set(['sun', 'area', 'point', 'spot', 'hemi']);
/** 能投影的灯：点光是 cube map（6 遍），代价高但确实能用；area/hemi 在 three 里没有阴影 */
const SHADOWABLE = new Set(['sun', 'spot', 'point']);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : d;
const num3 = (v: unknown): [number, number, number] | null => {
  if (!Array.isArray(v) || v.length !== 3) return null;
  return v.every(n => typeof n === 'number' && Number.isFinite(n)) ? (v as [number, number, number]) : null;
};
const num2 = (v: unknown): [number, number] | null => {
  if (!Array.isArray(v) || v.length !== 2) return null;
  return v.every(n => typeof n === 'number' && Number.isFinite(n)) ? (v as [number, number]) : null;
};
const num4 = (v: unknown): [number, number, number, number] | null => {
  if (!Array.isArray(v) || v.length !== 4) return null;
  return v.every(n => typeof n === 'number' && Number.isFinite(n)) ? (v as [number, number, number, number]) : null;
};
/** 资产自带哪套 UV（`IRAsset.uv`）。未知值告警后按缺省 `'authored'` */
const parseUvMode = (
  v: unknown,
  path: string,
  warn: (code: string, path: string, message: string) => void,
): 'authored' | 'box' => {
  if (v === undefined || v === null || v === 'authored') return 'authored';
  if (v === 'box') return 'box';
  warn('ASSET_BAD_UV', path, `uv 只认 'authored' / 'box'，实际 ${JSON.stringify(v)}，按 authored 处理`);
  return 'authored';
};
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * 单位 + 上方向 → 局部修正矩阵（列主序，与 three 的 Matrix4.elements 一致）
 *
 * 库的世界是 **Z-up**（家装 / 建筑那一派的约定：XY 是地面，Z 是高度）。
 * `up` 说的是**资产自己的源文件**用哪套轴向：
 * - `'z'`（缺省）：源文件已经是 Z-up，只需要缩放。
 * - `'y'`：glTF / FBX / OBJ 那一派（Y-up），绕 X 轴 +90° 转进 Z-up 世界，
 *   使 (0,1,0) → (0,0,1)、(0,0,1) → (0,-1,0)。
 *   **GLB 必须显式写 `up:'y'`** —— 那是 glTF 规范写死的轴向，不是库的缺省。
 */
export function localFixMatrix(unitScale: number, up: UpAxis): number[] {
  const s = unitScale;
  if (up === 'y') {
    return [
      s, 0, 0, 0,
      0, 0, s, 0,
      0, -s, 0, 0,
      0, 0, 0, 1,
    ];
  }
  return [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, 0, 0, 0, 1];
}

function countTriangles(geometry: IRAsset['geometry'], fallbackSlots: number): { tris: number; slots: number } {
  const g = geometry as unknown as {
    index?: { count: number } | null;
    attributes?: Record<string, { count: number }>;
    groups?: { start: number; count: number }[];
  };
  /* three 的 BufferGeometry 用小写 position；旧导出里出现过大写 POSITION。
     只认大写会让所有运行时生成的几何 stats.triangles 变成 0。 */
  const pos = g?.attributes?.position ?? g?.attributes?.POSITION;
  const count = g?.index?.count ?? pos?.count ?? 0;
  return { tris: Math.floor(count / 3), slots: Math.max(1, g?.groups?.length ?? fallbackSlots) };
}

/**
 * 纹样层的"出厂格子"由 `materials/pattern.ts` 的 `OVERLAY_DEFAULT` 统一提供
 * （那里是唯一一份：normalize 与 patch 都从它取，换纹样不会换出一套新缝）。
 */

export const DEFAULT_MATERIAL = (id: string): NormalizedMaterial => ({
  id,
  base: 'generic',
  bump: { scale: 22, amount: 0, aspect: [1, 1, 1] },
  bumpExplicit: { scale: false, amount: false, aspect: false },
  surface: null,
  pattern: null,
  patternAmount: 0,
  overlay: null,
  unevenness: { scale: null, rotate90: false, amount: null },
  physical: {
    clearcoat: null, clearcoatRoughness: null, sheen: null, sheenColor: null, sheenRoughness: null,
    anisotropy: null, anisotropyRotation: null, specularIntensity: null, specularColor: null,
    transmission: null, thickness: null, attenuationColor: null, ior: null,
  },
  texture: { scale: 1, rotation: 0 },
  map: null,
  color: '#ffffff',
  tint: 'multiply',
  roughness: 1,
  roughnessExplicit: false,
  metalness: 0,
  normal: null,
  orm: null,
  ao: null,
  emissive: { color: '#000000', map: null, intensity: 0 },
  alpha: 'opaque',
  alphaCutoff: 0.5,
  opacity: 1,
  doubleSided: false,
  blockLight: false,
  defaultOverlay: null,
});

/**
 * 单个材质描述符 → 归一化材质。
 *
 * 抽出来是为了 `patch`：运行时换槽位材质时拿到的是一段描述符（不是 IR 里的 id），
 * 必须走同一套校验与默认值，否则 patch 出来的材质和 setScene 出来的不是一回事。
 */
export function normalizeMaterial(
  raw: unknown,
  id: string,
  warn: (code: string, path: string, message: string) => void = () => {},
): NormalizedMaterial | null {
  if (!isObj(raw)) {
    warn('MAT_BAD', `materials.${id}`, '材质不是对象，已跳过');
    return null;
  }
  const p = isObj(raw.pbr) ? raw.pbr : {};
  const m = DEFAULT_MATERIAL(id);
  m.base = typeof raw.base === 'string' ? raw.base : 'generic';
  if (isObj(raw.bump)) {
    const asp = Array.isArray(raw.bump.aspect) ? num3(raw.bump.aspect) : null;
    const numOr = (v: unknown): number | null =>
      (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const sc = numOr(raw.bump.scale);
    const amt = numOr(raw.bump.amount);
    m.bump = {
      scale: sc !== null ? Math.max(0, sc) : 22,
      amount: amt !== null ? Math.min(1, Math.max(0, amt)) : 0.15,
      aspect: asp ? [Math.max(asp[0], 0.01), Math.max(asp[1], 0.01), Math.max(asp[2], 0.01)] : [1, 1, 1],
    };
    m.bumpExplicit = { scale: sc !== null, amount: amt !== null, aspect: asp !== null };
  }
  /* 织物没有整体凹凸层（见 `bases.ts` 的 detailPreset）：写了也不会生效，
     说一句，别让调用者调完发现画面没反应。 */
  if (m.bump.amount > 0 && resolveBase(m.base)?.category === 'fabric') {
    warn('MAT_BUMP_IGNORED', `materials.${id}.bump`,
      '织物类材质不再有整体凹凸（世界空间噪声层），bump 已忽略');
  }
  if (isObj(raw.surface)) {
    const sf = raw.surface;
    const sizeRaw = Array.isArray(sf.size) ? num2(sf.size) : null;
    const colors = Array.isArray(sf.colors)
      ? sf.colors.filter((c): c is string | number => typeof c === 'string' || typeof c === 'number').slice(0, 4)
      : [];
    const params = Array.isArray(sf.params)
      ? sf.params.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).slice(0, 4)
      : [];
    m.surface = {
      size: sizeRaw && sizeRaw[0] > 0 && sizeRaw[1] > 0 ? sizeRaw : null,
      colors,
      params,
      seed: num(sf.seed, 0),
    };
  }
  if (isObj(raw.pattern)) {
    const pt = raw.pattern;
    const kind = pt.kind === 'tile' ? 'tile'
      : pt.kind === 'stripe' ? 'stripe'
      : pt.kind === 'checker' ? 'checker'
      : pt.kind === 'herringbone' ? 'herringbone'
      : 'plank';
    const cellRaw = Array.isArray(pt.cell) ? num2(pt.cell) : null;
    if (!cellRaw) {
      warn('PAT_BAD_CELL', `materials.${id}.pattern.cell`, '拼缝层缺 cell，已忽略这一层');
    } else if (cellRaw[0] <= 0 || cellRaw[1] <= 0) {
      warn('PAT_BAD_CELL', `materials.${id}.pattern.cell`, 'cell 必须为正，已忽略这一层');
    } else {
      m.pattern = {
        kind,
        cell: cellRaw,
        offset: clamp01(num(pt.offset, kind === 'tile' ? 0 : 1)),
        jitter: clamp01(num(pt.jitter, kind === 'tile' ? 0 : 1)),
        rows: Math.max(1, Math.round(num(pt.rows, 2))),
        seam: Math.max(0, num(pt.seam, 0.0055)),
        depth: Math.max(0, Math.min(1, num(pt.depth, 0.58))),
        tint: clamp01(num(pt.tint, 0)),
        color: typeof pt.color === 'string' || typeof pt.color === 'number' ? pt.color : '#2a1a0e',
        rotate: pt.rotate === true,
        /* 姿态是一个枚举；老数据里的三个布尔仍认（tileRotate > rotate4 > mirror），
           但只可能落成一条 —— 它们本来就是互斥的。 */
        pose: isOverlayPose(pt.pose)
          ? pt.pose
          : pt.tileRotate === true ? 'tileRotate'
            : pt.rotate4 === true ? 'rotate4'
              : pt.mirror === true ? 'mirror' : 'none',
      };
    }
  }
  /* 纹样层（§8.8 overlayTexture*）：和 pattern 共用一条通道。
     overlay 给了就按它重建（格子用逐项长度或该 kind 的出厂值，固定 1.0 倍率），
     pattern 单独给就原样用；两个都给时 overlay 说了算 —— 它是产品化的那套字段。 */
  if (isObj(raw.overlay)) {
    const ov = raw.overlay;
    const KIND = ov.texture;
    if (KIND === 'none' || KIND == null) {
      m.pattern = null;
      m.patternAmount = 0;
      m.overlay = { texture: 'none', strength: 0 };
    } else if (isOverlayKind(KIND)) {
      /* 逐项手调值：只有写了的才进 tune，其余走出厂值 —— 这样"没调过"和
         "调回了出厂值"在 JSON 里是两种状态，但画面一致（面板也不慌）。 */
      const tune: OverlayTuning = {};
      const on = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
      if (on(ov.seam)) tune.seam = Math.min(0.05, Math.max(0.0005, ov.seam));
      if (on(ov.depth)) tune.depth = clamp01(ov.depth);
      if (on(ov.tint)) tune.tint = clamp01(ov.tint);
      if (typeof ov.color === 'string' || typeof ov.color === 'number') tune.color = ov.color;
      if (on(ov.length)) tune.length = Math.max(0.05, Math.min(4, ov.length));
      if (on(ov.width)) tune.width = Math.max(0.02, Math.min(1, ov.width));
      if (on(ov.band)) tune.band = Math.max(0.01, Math.min(1, ov.band));
      if (ov.stagger === 'random' || ov.stagger === 'rows') tune.stagger = ov.stagger;
      if (on(ov.rows)) tune.rows = Math.max(1, Math.min(8, Math.round(ov.rows)));
      if (on(ov.dist)) tune.dist = clamp01(ov.dist);
      if (ov.rotate === true) tune.rotate = true;
      /* 姿态三选一：新字段 `pose` 优先；老数据里的布尔仍认（按互斥优先级折算） */
      if (isOverlayPose(ov.pose)) tune.pose = ov.pose;
      else if (ov.tileRotate === true) tune.pose = 'tileRotate';
      else if (ov.rotate4 === true) tune.pose = 'rotate4';
      else if (ov.mirror === true) tune.pose = 'mirror';
      m.pattern = overlayPattern(KIND, tune);
      m.patternAmount = Math.min(100, Math.max(0, num(ov.strength, 100))) / 100;
      m.overlay = { texture: KIND, strength: m.patternAmount * 100, ...tune };
    } else {
      warn('OVERLAY_BAD', `materials.${id}.overlay.texture`, `未知纹样 ${String(KIND)}，已忽略`);
    }
  } else if (m.pattern) {
    m.patternAmount = 1;
    /* 老场景只写了 pattern（工艺级手写拼缝）：产品化的那一份按它反推 ——
       面板因此能显示"板条/100%"，而不是在有一圈板缝的地板上说"无纹样"。 */
    m.overlay = {
      texture: m.pattern.kind,
      strength: 100,
      /* 逐项值一并带出来：手写过 seam/tint/错缝的料，面板要显示它的真值 ——
         否则一拖滑杆就从"画面里那条缝"跳到"出厂值"，别处会莫名其妙地变。 */
      seam: m.pattern.seam,
      depth: m.pattern.depth,
      tint: m.pattern.tint,
      color: m.pattern.color,
      length: m.pattern.cell[0],
      width: m.pattern.cell[1],
      stagger: m.pattern.jitter > 0 ? 'random' : 'rows',
      rows: m.pattern.rows,
      /* 随机错缝时 offset 不参与，别把它当"错位距离"露出来（切到规则时会变成齐缝） */
      ...(m.pattern.jitter > 0 ? {} : { dist: m.pattern.offset }),
      /* 姿态开关是"关"就不写：JSON 里只留真正打开的那几项 */
      ...(m.pattern.rotate ? { rotate: true } : {}),
      ...(m.pattern.pose !== 'none' ? { pose: m.pattern.pose } : {}),
    };
  }

  /* 整体凹凸（§8.8 unevenness*）：只存"调用者说了什么"，缺省在 createMaterial 落。
     旋转是**勾选项**（0° / 90°），不是滑杆：这一层只用来把木纹的丝状方向转过来，
     中间角度既没有物理含义、也没人会用（噪声体转 37° 还是噪声）。
     旧的 `rotation`（度）仍然读，按最近的 90° 折算；不是 90 的整数倍时说一句，
     否则老场景会"看起来没变/变了"，但没人知道为什么。 */
  if (isObj(raw.unevenness)) {
    const un = raw.unevenness;
    if (typeof un.scale === 'number' && Number.isFinite(un.scale)) m.unevenness.scale = Math.min(4, Math.max(0, un.scale));
    if (typeof un.rotate90 === 'boolean') m.unevenness.rotate90 = un.rotate90;
    if (typeof un.rotation === 'number' && Number.isFinite(un.rotation)) {
      const turns = ((Math.round(un.rotation / 90) % 4) + 4) % 4;
      m.unevenness.rotate90 = turns % 2 === 1;
      if (Math.abs(un.rotation - Math.round(un.rotation / 90) * 90) > 1e-6) {
        warn('MAT_ROTATION_SNAPPED', `materials.${id}.unevenness.rotation`,
          `整体凹凸旋转已改为 90° 勾选，${un.rotation}° 按最近的 90° 折算`);
      }
    }
    if (typeof un.amount === 'number' && Number.isFinite(un.amount)) m.unevenness.amount = Math.min(4, Math.max(0, un.amount));
  }

  /* 物理属性：角度一律存弧度（表格写的是度） */
  const ph = m.physical;
  const numOrNull = (v: unknown): number | null =>
    (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const colorOrNull = (v: unknown): string | number | null =>
    (typeof v === 'string' || typeof v === 'number' ? v : null);
  ph.clearcoat = numOrNull(p.clearcoat);
  ph.clearcoatRoughness = numOrNull(p.clearcoatRoughness);
  ph.sheen = numOrNull(p.sheen);
  ph.sheenColor = colorOrNull(p.sheenColor);
  ph.sheenRoughness = numOrNull(p.sheenRoughness);
  ph.anisotropy = numOrNull(p.anisotropy);
  ph.anisotropyRotation = numOrNull(p.anisotropyRotation);
  if (ph.anisotropyRotation !== null) ph.anisotropyRotation = (ph.anisotropyRotation * Math.PI) / 180;
  ph.specularIntensity = numOrNull(p.specularIntensity);
  ph.specularColor = colorOrNull(p.specularColor);
  ph.transmission = numOrNull(p.transmission);
  ph.thickness = numOrNull(p.thickness);
  ph.attenuationColor = colorOrNull(p.attenuationColor);
  ph.ior = numOrNull(p.ior);

  if (typeof p.textureScale === 'number' && Number.isFinite(p.textureScale)) {
    m.texture.scale = Math.min(4, Math.max(0, p.textureScale));
  }
  if (typeof p.textureRotation === 'number' && Number.isFinite(p.textureRotation)) {
    m.texture.rotation = (p.textureRotation * Math.PI) / 180;
  }

  if (typeof raw.map === 'string') m.map = raw.map;
  if (typeof p.color === 'string' || typeof p.color === 'number') m.color = p.color;
  if (p.tint === 'replace') m.tint = 'replace';
  m.roughness = Math.min(1, Math.max(0, num(p.roughness, 1)));
  /* glTF 的缺省粗糙度就是 1，所以"写了 1"等于"没写"：不能把它当成
     "要把这块料调到最糙"（老场景里 `pbr.roughness:1` 全是这个意思）。
     真要 1.0 的，走 §8.8 的参数面（面板/ patch 写的是绝对值偏移）。 */
  m.roughnessExplicit = typeof p.roughness === 'number' && Number.isFinite(p.roughness) && p.roughness !== 1;
  m.metalness = Math.min(1, Math.max(0, num(p.metalness, 0)));
  if (isObj(p.normal) && typeof p.normal.map === 'string') {
    m.normal = {
      map: p.normal.map,
      scale: num(p.normal.scale, 1),
      flipY: p.normal.flipY === true,
    };
  }
  if (isObj(p.orm) && typeof p.orm.map === 'string') {
    m.orm = { map: p.orm.map, aoStrength: Math.max(0, num(p.orm.aoStrength, 1)) };
  }
  if (isObj(p.ao) && typeof p.ao.map === 'string') {
    m.ao = { map: p.ao.map, strength: num(p.ao.strength, 1) };
  }
  if (isObj(p.emissive)) {
    m.emissive = {
      color: typeof p.emissive.color === 'string' || typeof p.emissive.color === 'number' ? p.emissive.color : '#000000',
      map: typeof p.emissive.map === 'string' ? p.emissive.map : null,
      intensity: num(p.emissive.intensity, 0),
    };
  }
  if (p.alpha === 'mask' || p.alpha === 'blend') m.alpha = p.alpha;
  m.alphaCutoff = Math.min(1, Math.max(0, num(p.alphaCutoff, 0.5)));
  m.opacity = Math.min(1, Math.max(0, num(p.opacity, 1)));
  m.doubleSided = p.doubleSided === true;
  m.blockLight = p.blockLight === true;
  if (isObj(raw.defaultOverlay) && typeof raw.defaultOverlay.kind === 'string') {
    m.defaultOverlay = raw.defaultOverlay as unknown as NormalizedMaterial['defaultOverlay'];
  }
  return m;
}

export function normalizeIR(ir: IR): { ir: NormalizedIR; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const warn = (code: string, path: string, message: string) => warnings.push({ code, path, message });

  if (!isObj(ir)) throw new TypeError('normalizeIR: ir 必须是一个对象');

  const units: LengthUnit = ir.units === 'mm' || ir.units === 'cm' ? ir.units : 'm';
  const up: UpAxis = ir.up === 'y' ? 'y' : 'z';
  if (ir.units && !(ir.units in UNIT_SCALE)) warn('IR_UNITS_UNKNOWN', 'units', `未知单位 ${String(ir.units)}，按米处理`);
  if (ir.up && ir.up !== 'y' && ir.up !== 'z') warn('IR_UP_UNKNOWN', 'up', `未知上方向 ${String(ir.up)}，按 Z-up 处理`);

  /* ── 贴图（原样托管，所有权在 setScene 时移交） ─────────
     先于材质处理：材质要按 id 查到贴图，查不到就降级并告警。 */
  const textures = new Map<string, NonNullable<IR['textures']>[string]>();
  for (const [id, tex] of Object.entries(ir.textures ?? {})) {
    if (!isObj(tex) || tex.source == null) { warn('TEX_BAD', `textures.${id}`, '贴图缺少 source，已跳过'); continue; }
    const sizeRaw = Array.isArray(tex.size) ? num2(tex.size) : null;
    if (Array.isArray(tex.size) && !(sizeRaw && sizeRaw[0] > 0 && sizeRaw[1] > 0)) {
      warn('TEX_BAD_SIZE', `textures.${id}.size`, 'size 必须是两个正数（一张图覆盖多少米），已忽略');
    }
    textures.set(id, {
      ...tex,
      /* size 非法就当没写：缺省 = 铺满 UV 0~1，不会被错算成平铺 */
      size: sizeRaw && sizeRaw[0] > 0 && sizeRaw[1] > 0 ? sizeRaw : undefined,
      channel: tex.channel === 1 ? 1 : 0,
    } as NonNullable<IR['textures']>[string]);
  }

  /* ── 材质 ───────────────────────────────────────────── */
  const materials = new Map<string, NormalizedMaterial>();
  for (const [id, raw] of Object.entries(ir.materials ?? {})) {
    const m = normalizeMaterial(raw, id, warn);
    if (!m) continue;
    /* 贴图引用必须查得到；查不到就降级成"没有这张图"，不静默画错 */
    const drop = (slot: string, ref: string | null | undefined): string | null => {
      if (typeof ref !== 'string') return null;
      if (textures.has(ref)) return ref;
      warn('TEX_MISSING', `materials.${id}.${slot}`, `引用了不存在的贴图 ${ref}，该槽已忽略`);
      return null;
    };
    m.map = drop('map', m.map);
    if (m.normal && !drop('pbr.normal', m.normal.map)) m.normal = null;
    if (m.orm && !drop('pbr.orm', m.orm.map)) m.orm = null;
    if (m.ao && !drop('pbr.ao', m.ao.map)) m.ao = null;
    if (m.emissive.map && !drop('pbr.emissive', m.emissive.map)) m.emissive.map = null;
    materials.set(id, m);
  }

  /* ── 资产 ───────────────────────────────────────────── */
  const assets = new Map<string, NormalizedAsset>();
  let totalTris = 0;
  for (const [id, raw] of Object.entries(ir.assets ?? {})) {
    if (!isObj(raw) || raw.geometry == null) {
      warn('ASSET_BAD', `assets.${id}`, '资产缺少 geometry，已跳过');
      continue;
    }
    const aUnits = raw.units === 'mm' || raw.units === 'cm' ? raw.units : (raw.units === 'm' ? 'm' : units);
    const aUp: UpAxis = raw.up === 'z' ? 'z' : (raw.up === 'y' ? 'y' : up);
    const unitScale = UNIT_SCALE[aUnits];
    if (aUnits !== units) {
      warn('ASSET_UNIT_OVERRIDE', `assets.${id}.units`,
        `资产单位 ${aUnits} 与场景 ${units} 不一致，已按资产声明换算（×${unitScale}）`);
    }
    const { tris, slots } = countTriangles(raw.geometry, num(raw.slots, 1));
    totalTris += tris;

    /* 动画片段：clip 是 three 的普通对象，没有 GPU 资源，库只借引用 */
    const clips: NormalizedClip[] = [];
    if (Array.isArray(raw.clips)) {
      const seenKeys = new Set<string>();
      raw.clips.forEach((entry, ci) => {
        const path = `assets.${id}.clips[${ci}]`;
        if (!isObj(entry) || typeof entry.key !== 'string' || entry.key === ''
            || !isObj(entry.clip) || !Array.isArray(entry.clip.tracks)
            || typeof entry.clip.duration !== 'number' || !Number.isFinite(entry.clip.duration)) {
          warn('ANIM_BAD_CLIP', path, 'clip 需要非空 key 与 three AnimationClip，已跳过');
          return;
        }
        if (seenKeys.has(entry.key)) {
          warn('ANIM_DUP_CLIP_KEY', `${path}.key`, `重复 clip key ${entry.key}，已跳过`);
          return;
        }
        seenKeys.add(entry.key);
        const c = entry.clip;
        const name = typeof entry.name === 'string' && entry.name
          ? entry.name
          : (typeof c.name === 'string' && c.name ? c.name : entry.key);
        clips.push({
          key: entry.key,
          name,
          clip: c as unknown as AnimationClip,
          duration: c.duration as number,
          tracks: (c.tracks as unknown[]).length,
        });
      });
    }

    const b = Array.isArray(raw.bounds) && raw.bounds.length === 2 ? raw.bounds : null;
    assets.set(id, {
      geometry: raw.geometry,
      fix: localFixMatrix(unitScale, aUp),
      unitScale,
      up: aUp,
      slots: Math.max(1, Math.round(num(raw.slots, slots))),
      bounds: b && Array.isArray(b[0]) && Array.isArray(b[1])
        ? [b[0] as number[], b[1] as number[]]
        : null,
      uvMeters: num2(raw.uvMeters),
      uvBox: parseUvMode(raw.uv, `assets.${id}.uv`, warn) === 'box',
      normalFlipY: raw.normalFlipY === true,
      lods: Array.isArray(raw.lods) ? raw.lods : undefined,
      clips,
      triangles: tris,
    });
  }

  /* ── 物件 ───────────────────────────────────────────── */
  const items: NormalizedItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < (ir.items?.length ?? 0); i++) {
    const raw = ir.items[i];
    const path = `items[${i}]`;
    if (!isObj(raw)) { warn('ITEM_BAD', path, '物件不是对象，已跳过'); continue; }
    if (typeof raw.id !== 'string' || raw.id === '') { warn('ITEM_NO_ID', path, '物件缺少 id，已跳过'); continue; }
    if (seen.has(raw.id)) { warn('ITEM_DUP_ID', `${path}.id`, `重复 id ${raw.id}，保留先出现的那个`); continue; }
    if (typeof raw.asset !== 'string' || !assets.has(raw.asset)) {
      warn('ITEM_NO_ASSET', `${path}.asset`, `引用了不存在的资产 ${String(raw.asset)}，已跳过`);
      continue;
    }
    const m = raw.matrix as ArrayLike<number> | undefined;
    if (!m || m.length !== 16 || !Array.from(m).every(n => Number.isFinite(n))) {
      warn('ITEM_BAD_MATRIX', `${path}.matrix`, '矩阵必须是 16 个有限数字，已跳过');
      continue;
    }
    seen.add(raw.id);

    const mats: (string | null)[] = [];
    for (const [si, mid] of (raw.materials ?? []).entries()) {
      if (mid === null || mid === undefined) { mats[si] = null; continue; }
      if (typeof mid !== 'string' || !materials.has(mid)) {
        warn('ITEM_MAT_MISSING', `${path}.materials[${si}]`, `引用了不存在的材质 ${String(mid)}，该槽回退默认`);
        mats[si] = null;
        continue;
      }
      mats[si] = mid;
    }

    /* 动画：root 是每件独立的 Object3D（由调用者挂进 actors），库只借引用 */
    let animationRoot: Object3D | null = null;
    if (raw.animationRoot != null) {
      if (isObj(raw.animationRoot) && raw.animationRoot.isObject3D === true) {
        animationRoot = raw.animationRoot as unknown as Object3D;
      } else {
        warn('ANIM_BAD_ROOT', `${path}.animationRoot`, 'animationRoot 必须是 three Object3D，已忽略');
      }
    }
    const anim: NormalizedItemAnimation = { clips: [], speed: 1, time: null };
    if (raw.animation != null) {
      if (!isObj(raw.animation)) {
        warn('ANIM_BAD_STATE', `${path}.animation`, 'animation 必须是对象，已忽略');
      } else {
        const a = raw.animation;
        if (a.speed !== undefined) {
          if (typeof a.speed === 'number' && Number.isFinite(a.speed)) anim.speed = a.speed;
          else warn('ANIM_BAD_SPEED', `${path}.animation.speed`, 'speed 必须是有限数字，按 1 处理');
        }
        if (a.time !== undefined) {
          if (typeof a.time === 'number' && Number.isFinite(a.time)) anim.time = a.time;
          else warn('ANIM_BAD_TIME', `${path}.animation.time`, 'time 必须是有限数字，已忽略');
        }
        if (Array.isArray(a.clips)) {
          const known = new Set(assets.get(raw.asset)!.clips.map((c) => c.key));
          const seen = new Set<string>();
          a.clips.forEach((c, ci) => {
            const cp = `${path}.animation.clips[${ci}]`;
            if (!isObj(c) || typeof c.clip !== 'string' || c.clip === '') {
              warn('ANIM_BAD_STATE', cp, 'clip 必须是资产里的 clip key，已跳过');
              return;
            }
            if (!known.has(c.clip)) {
              warn('ANIM_UNKNOWN_CLIP', `${cp}.clip`, `资产没有 clip ${c.clip}，已跳过`);
              return;
            }
            if (seen.has(c.clip)) {
              warn('ANIM_DUP_STATE_CLIP', `${cp}.clip`, `重复 clip ${c.clip}，保留先出现的`);
              return;
            }
            seen.add(c.clip);
            anim.clips.push({
              clip: c.clip,
              on: c.on === true,
              loop: c.loop !== false,
            });
          });
        }
        if (anim.clips.length && !animationRoot) {
          warn('ANIM_NO_ROOT', `${path}.animationRoot`, '有播放状态但没有 animationRoot，不会驱动节点');
        }
      }
    }

    const rs = isObj(raw.renderState) ? raw.renderState : {};
    items.push({
      id: raw.id,
      asset: raw.asset,
      matrix: Array.from(m),
      pivot: num3(raw.pivot),
      materials: mats,
      overlays: Array.isArray(raw.overlays) ? raw.overlays : [],
      visible: rs.visible !== false,
      castShadow: rs.castShadow !== false,
      receiveShadow: rs.receiveShadow !== false,
      dynamic: raw.dynamic !== false,
      animationRoot,
      animation: anim,
    });
  }

  /* ── 灯槽 ───────────────────────────────────────────── */
  const slots: (NormalizedLight | null)[] = [];
  let shadowCount = 0;
  /* id 查重：重名不静默改名（那会让调用者手里的 id 悄悄指向另一盏灯），
     只把后出现的那盏降级成"没有 id"。 */
  const seenIds = new Set<string>();
  const rawSlots = Array.isArray(ir.lights?.slots) ? ir.lights!.slots : [];
  if (!rawSlots.length) warn('LIGHTS_EMPTY', 'lights.slots', '没有灯槽，场景将只有环境光');
  for (let i = 0; i < rawSlots.length; i++) {
    const raw = rawSlots[i];
    if (raw == null) { slots.push(null); continue; }
    if (!isObj(raw) || !LIGHT_TYPES.has(String(raw.type))) {
      warn('LIGHT_BAD', `lights.slots[${i}]`, '灯的类型无效，槽位留空');
      slots.push(null);
      continue;
    }
    const t = raw.type as IRLight['type'];
    let shadow = raw.shadow === true;
    if (shadow && !SHADOWABLE.has(t)) {
      warn('LIGHT_SHADOW_UNSUPPORTED', `lights.slots[${i}].shadow`, `${t} 不支持投影，已关闭`);
      shadow = false;
    }
    if (shadow) shadowCount++;
    /* 空串 / 非字符串等于没写；重名降级并告警 */
    let id: string | null = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    if (id !== null) {
      if (seenIds.has(id)) {
        warn('LIGHT_DUPLICATE_ID', `lights.slots[${i}].id`,
          `灯 id "${id}" 重复，这个槽位改为按下标寻址（不自动改名）`);
        id = null;
      } else {
        seenIds.add(id);
      }
    }
    slots.push({
      id,
      type: t,
      color: typeof raw.color === 'string' || typeof raw.color === 'number' ? raw.color : '#ffffff',
      intensity: Math.max(0, num(raw.intensity, 1)),
      dir: num2(raw.dir),
      matrix: Array.isArray(raw.matrix) || ArrayBuffer.isView(raw.matrix) ? Array.from(raw.matrix as ArrayLike<number>) : null,
      size: num2(raw.size),
      pos: num3(raw.pos),
      rot: num3(raw.rot) ?? (() => {
        const r2 = num2(raw.rot);
        return r2 ? [r2[0], r2[1], 0] as [number, number, number] : null;
      })(),
      target: num3(raw.target),
      distance: num(raw.distance, 0),
      decay: num(raw.decay, 2),
      angle: num(raw.angle, Math.PI / 3),
      penumbra: Math.min(1, Math.max(0, num(raw.penumbra, 0))),
      shadow,
      skyColor: typeof raw.skyColor === 'string' || typeof raw.skyColor === 'number' ? raw.skyColor : '#ffffff',
      groundColor: typeof raw.groundColor === 'string' || typeof raw.groundColor === 'number' ? raw.groundColor : '#444444',
    });
  }
  /* 只提醒代价，不截断：投影开关是逐灯的，调用者可以自己权衡要不要为第三盏灯
     多花一趟全场景深度渲染。 */
  if (shadowCount > 2) warn('LIGHTS_SHADOW_BUDGET', 'lights.slots',
    `投影灯 ${shadowCount} 盏，每盏 = 每帧一趟全场景深度渲染，建议不超过 2`);
  if (slots.length > 8) warn('LIGHTS_TOO_MANY', 'lights.slots', `灯槽 ${slots.length} 个，建议不超过 8`);

  const env = isObj(ir.env) ? ir.env : {};

  /* ── 空气 ─────────────────────────────────────── */
  /* 雾缺省**关闭**：它是可选的气氛效果，也是最贵的一趟（每像素 16 步光线步进）。
     只有调用者显式写了 atmosphere.fog 才开，不给"什么都没说就替他开雾"这种默认。 */
  const atmosRaw = isObj(ir.atmosphere) ? ir.atmosphere : null;
  const fogSection = atmosRaw && isObj(atmosRaw.fog) ? atmosRaw.fog : null;
  const hasFogSection = fogSection !== null;
  const fogRaw: Record<string, unknown> = fogSection ?? {};
  const boxRaw = fogRaw.box;
  let fogBox: NormalizedFog['box'] = null;
  if (boxRaw != null) {
    const lo = Array.isArray(boxRaw) ? num3(boxRaw[0]) : null;
    const hi = Array.isArray(boxRaw) ? num3(boxRaw[1]) : null;
    if (lo && hi && lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2]) fogBox = [lo, hi];
    else warnings.push({ code: 'FOG_BAD_BOX', path: 'atmosphere.fog.box', message: '不是合法的 [min,max]，改用场景包围盒' });
  }

  const apRaw = isObj(fogRaw.aperture) ? fogRaw.aperture : null;
  const apRect = apRaw ? num4(apRaw.rect) : null;
  /* 缺省 'y'：世界是 Z-up，'y' 是进深轴 —— 缺省给的就是"最里那面墙上的窗"。
     （Y-up 时代缺省是 'z'，那正是同一个物理平面：两个世界的关系是 z旧 = −y新。） */
  const apAxis = apRaw && (apRaw.axis === 'x' || apRaw.axis === 'y' || apRaw.axis === 'z') ? apRaw.axis : 'y';
  let fogAperture: NormalizedFog['aperture'] = null;
  if (apRaw && apRect) {
    fogAperture = {
      axis: apAxis,
      at: num(apRaw.at, 0),
      rect: apRect,
      softness: Math.max(0, num(apRaw.softness, 0.25)),
    };
  } else if (apRaw) {
    warnings.push({
      code: 'FOG_BAD_APERTURE',
      path: 'atmosphere.fog.aperture.rect',
      message: '需要 4 个数 [u0,u1,v0,v1]，已忽略光轴',
    });
  }

  /* 光轴遮挡体：最多 8 个（着色器里是定长数组）。非法条目跳过并告警，
     不要因为一条坏数据把整组光轴关掉。 */
  const blockRaw = Array.isArray(fogRaw.blockers) ? fogRaw.blockers : [];
  const fogBlockers: NormalizedFog['blockers'] = [];
  for (let i = 0; i < blockRaw.length && fogBlockers.length < 8; i++) {
    const item = blockRaw[i];
    const boxv = isObj(item) ? item.box : item;
    const lo = Array.isArray(boxv) ? num3(boxv[0]) : null;
    const hi = Array.isArray(boxv) ? num3(boxv[1]) : null;
    if (lo && hi && lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2]) fogBlockers.push([lo, hi]);
    else {
      warnings.push({
        code: 'FOG_BAD_BLOCKER',
        path: `atmosphere.fog.blockers[${i}]`,
        message: '不是合法的 [min,max]，已跳过',
      });
    }
  }

  const fogDensity = Math.max(0, num(fogRaw.density, hasFogSection ? 0.012 : 0));
  const fogShaft = Math.max(0, num(fogRaw.shaftGain, 0.16));
  if (fogDensity > 0 && fogShaft > 0 && !fogAperture) {
    warnings.push({
      code: 'FOG_NO_APERTURE',
      path: 'atmosphere.fog.aperture',
      message: '雾开了但没给窗口矩形，光轴无法投影（只会有均匀雾）',
    });
  }

  const atmosphere = {
    fog: {
      density: fogDensity,
      shaftGain: fogShaft,
      uniform: clamp01(num(fogRaw.uniform, 0.45)),
      haze: typeof fogRaw.haze === 'string' || typeof fogRaw.haze === 'number' ? fogRaw.haze : '#20242e',
      box: fogBox,
      aperture: fogAperture,
      blockers: fogBlockers,
    } satisfies NormalizedFog,
  };

  const out: NormalizedIR = {
    version: 1,
    units,
    up,
    assets,
    materials,
    textures,
    items,
    lights: {
      slots,
      shadowFocus: num3(ir.lights?.shadowFocus),
    },
    env: {
      preset: typeof env.preset === 'string' ? env.preset : 'interior-day',
      intensity: num(env.intensity, 1),
      rotation: num(env.rotation, 0),
      /* 缺省 0.93：旧版本这一份曝光（1）× 调色 pass 里的 0.93，效果一样。
         两处合一份之后，0.93 只能落在这一处。 */
      exposure: num(env.exposure, 0.93),
      /* 字符串 / 数值颜色 / 程序化天空对象，三种都原样带下去。
         （数值颜色在 HomeRenderer 里转成 #rrggbb，色值本身的解析归那一处） */
      background: (typeof env.background === 'string' || typeof env.background === 'number'
        || (isObj(env.background) && typeof env.background.zenith === 'string')
        ? env.background
        : '#000000') as IRBackground,
    },
    atmosphere,
    counts: {
      assets: assets.size,
      items: items.length,
      materials: materials.size,
      textures: textures.size,
      triangles: totalTris,
    },
  };

  return { ir: out, warnings };
}
