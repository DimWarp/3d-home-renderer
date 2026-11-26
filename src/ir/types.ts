import type { BufferGeometry, Texture } from 'three';

/** 长度单位。内部一律米，只在入口换算 */
export type LengthUnit = 'm' | 'mm' | 'cm';
/** 上方向。内部一律 Y-up，只在入口换算 */
export type UpAxis = 'y' | 'z';

/** 内建质感（封闭列表，随库版本走）。v1 只实现 generic */
export type SurfaceBase =
  | 'generic'
  | 'oak' | 'walnut' | 'darkwood'
  | 'marble' | 'travertine' | 'terrazzo' | 'concrete'
  | 'limewash' | 'clay' | 'paint'
  | 'fabric' | 'velvet' | 'boucle' | 'linen'
  | 'metal' | 'glass';

export interface IRTexture {
  source: Texture;
  colorSpace?: 'srgb' | 'linear';
  wrap?: 'repeat' | 'clamp';
  aniso?: number;
}

export interface IRMaterial {
  /** 内建质感 id；缺省 'generic' */
  base?: SurfaceBase;
  /** 整体凹凸：只暴露尺度与强度 */
  bump?: { scale?: number; amount?: number };
  /** 颜色贴图 id */
  map?: string | null;
  pbr?: {
    color?: string | number;
    tint?: 'multiply' | 'replace';
    roughness?: number;
    metalness?: number;
    normal?: { map: string; scale?: number; flipY?: boolean } | null;
    ao?: { map: string; strength?: number } | null;
    emissive?: { color?: string | number; map?: string | null; intensity?: number } | null;
    alpha?: 'opaque' | 'mask' | 'blend';
    alphaCutoff?: number;
    doubleSided?: boolean;
  };
  /** 叠加层预设（新建物件时拷给物件，不参与渲染） */
  defaultOverlay?: IROverlay | null;
}

/** 叠加层：分格、接缝、纹样。挂在物件上，尺寸依赖物件实际大小 */
export interface IROverlay {
  kind: string;
  block?: number;
  joint?: number;
  jointDepth?: number;
  offset?: number;
  angle?: number;
  border?: number;
  scale?: number;
  color?: string | number;
  opacity?: number;
}

export interface IRAsset {
  /** v1 只支持 'mesh'；'skinned' 留 v2 */
  kind?: 'mesh';
  geometry: BufferGeometry;
  bounds?: [number[], number[]];
  slots?: number;
  /** 一个 UV 单位等于多少米；缺省由包围盒推断 */
  uvMeters?: [number, number];
  /** 该资产的源文件单位，覆盖 IR 的全局 units */
  units?: LengthUnit;
  /** 该资产的源文件上方向，覆盖 IR 的全局 up */
  up?: UpAxis;
  normalFlipY?: boolean;
  lods?: BufferGeometry[];
}

export interface IRItem {
  id: string;
  asset: string;
  /** 世界矩阵，16 个数（列主序） */
  matrix: ArrayLike<number>;
  /** 局部枢轴点，矩阵绕它生效（门/窗铰链） */
  pivot?: [number, number, number] | null;
  /** 按槽位覆写材质；null 表示用资产默认 */
  materials?: (string | null)[];
  overlays?: IROverlay[];
  renderState?: {
    visible?: boolean;
    castShadow?: boolean;
    receiveShadow?: boolean;
  };
  /** true = 可动，永不进合批 */
  dynamic?: boolean;
}

export type LightType = 'sun' | 'area' | 'point' | 'spot' | 'hemi';

export interface IRLight {
  type: LightType;
  color?: string | number;
  /** 相对强度：1.0 = 基准场景里的取值 */
  intensity?: number;
  /** sun：方位角/仰角（度） */
  dir?: [number, number];
  /** area/point/spot：世界矩阵 */
  matrix?: ArrayLike<number>;
  /** area：宽高（米） */
  size?: [number, number];
  /** point/spot */
  pos?: [number, number, number];
  /** spot 的照射目标点 */
  target?: [number, number, number];
  distance?: number;
  decay?: number;
  /** spot：锥角（弧度）与半影 0~1 */
  angle?: number;
  penumbra?: number;
  /** hemi：天空色 / 地面色 */
  skyColor?: string | number;
  groundColor?: string | number;
  /** 只有 sun / spot 允许投影 */
  shadow?: boolean;
}

export interface IRLights {
  /** 固定槽位；数量与 type 在 setScene 时定死 */
  slots: (IRLight | null)[];
  /** 阴影拟合中心；缺省取相机前方 */
  shadowFocus?: [number, number, number] | null;
}

export interface IREnv {
  preset?: string;
  intensity?: number;
  rotation?: number;
  exposure?: number;
}

export interface IR {
  version: 1;
  units?: LengthUnit;
  up?: UpAxis;
  assets: Record<string, IRAsset>;
  materials?: Record<string, IRMaterial>;
  textures?: Record<string, IRTexture>;
  items: IRItem[];
  lights?: IRLights;
  env?: IREnv;
}
