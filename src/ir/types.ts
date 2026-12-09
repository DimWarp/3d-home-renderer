import type { AnimationClip, BufferGeometry, Object3D, Texture } from 'three';

/** 长度单位。内部一律米，只在入口换算 */
export type LengthUnit = 'm' | 'mm' | 'cm';
/** 上方向。库的世界一律 Z-up，只在入口换算一次 */
export type UpAxis = 'y' | 'z';

/**
 * 内建材质（封闭列表，随库版本走）。
 *
 * 六类基底 + generic 兜底，参数面按架构 §8.8 的「有/无」矩阵裁剪
 * （木 / 石 / 金属 / 织物 / 涂料 / 透明）。名字就是 legacy 材质目录的 id：
 * 木 oak/whiteoak/walnut/smoked/ash/darkwood、石 concrete/terrazzo/travertine/marble/slate、
 * 织物 linen/wool/boucle/rust/knit/velvet/ochre/leather/felt/rug、
 * 涂料 paint/chalk/limewash/clay/plaster、金属 metal、透明 glass。
 */
export type SurfaceBase =
  | 'generic'
  /* 木 */
  | 'oak' | 'whiteoak' | 'walnut' | 'smoked' | 'ash' | 'darkwood'
  /* 石 */
  | 'concrete' | 'terrazzo' | 'travertine' | 'marble' | 'slate'
  /* 织物 */
  | 'linen' | 'wool' | 'boucle' | 'rust' | 'knit' | 'velvet' | 'ochre'
  | 'leather' | 'felt' | 'rug' | 'fabric' | 'shortpile'
  /* 涂料 */
  | 'paint' | 'chalk' | 'limewash' | 'clay' | 'plaster'
  /* 金属 / 透明 */
  | 'metal' | 'glass' | 'pane';

export interface IRTexture {
  source: Texture;
  /** 只在声明时强制；不声明就保留 `Texture` 上的原值（GLTFLoader 已经设对） */
  colorSpace?: 'srgb' | 'linear';
  wrap?: 'repeat' | 'clamp';
  aniso?: number;
  /**
   * 一张图覆盖多少米 `[x, y]`。
   *
   * - **不给（缺省）= 一张图铺满 UV 0~1**，即 glTF 语义。GLB 自带贴图走这条，
   *   库不去推算 `repeat` —— 否则沙发上的布纹会被重复成 2.1×0.9 次。
   * - 给了才按米制平铺：`repeat = uvMeters / size`，与 `surface.size`（一块料多少米）同一套口径。
   */
  size?: [number, number];
  /**
   * 用哪套 UV。缺省 0（`uv`）。glTF 的 occlusion 常用 TEXCOORD_1，
   * 但本库的几何只保证有一套米制 `uv`，所以缺省不跟随加载器的 channel，
   * 想要第二套 UV 的调用者显式写 1。
   */
  channel?: 0 | 1;
}

/**
 * 程序化基底的**数据**部分：一块料多大、用什么配色、参数是多少。
 * 结构本身由 `base` 决定（见库内建基底表），这里只给"这一块料长什么样"。
 */
export interface IRSurface {
  /** 一块料铺多少米 [x, y]；缺省用基底的默认值 */
  size?: [number, number];
  /** 调色板（sRGB），最多四个（水磨石的骨料用第四色），语义由基底决定（木材：早材 / 晚材 / 导管） */
  colors?: (string | number)[];
  /** 基底专属参数，语义见文档的材质表 */
  params?: number[];
  /** 同一基底的不同随机种子 */
  seed?: number;
}

/**
 * 拼缝层：板条 / 方砖怎么拼。
 *
 * 它和 `base` 是两件事，必须分开：
 *   · `base` 回答"这块料是什么"（年轮、石纹、织纹），按 `surface.size` 铺；
 *   · `pattern` 回答"这些料怎么拼起来"（缝在哪、每块差多少色、缝多深），
 *     按米算，所以地板上一块板 1.9m、茶几上还是一块板 1.9m。
 * 合一的话，换板长就得连木纹一起缩放，木纹会跟着变大变小。
 */
export interface IRPattern {
  /** 拼法：plank 错缝板条 / tile 方砖 / stripe 条纹 / checker 方格 / herringbone 人字拼 */
  kind: 'plank' | 'tile' | 'stripe' | 'checker' | 'herringbone';
  /** 一块料多大（米）[沿 u, 沿 v]；plank 是 [板长, 板宽] */
  cell?: [number, number];
  /** 错缝：每行相对上一行平移多少块（0 齐缝 / 0.5 错半块） */
  offset?: number;
  /** 行间附加随机相位（0~1 块），打散规则错缝 */
  jitter?: number;
  /** 缝宽（米） */
  seam?: number;
  /** 缝深（相对高度，缝是一条沟） */
  depth?: number;
  /** 每块之间的亮度差幅度（0 = 每块一模一样） */
  tint?: number;
  /** 缝色（一般是深色，缝是填进去的胶/灰） */
  color?: string | number;
  /** 整层转 90°（只转纹样，不转基底） */
  rotate?: boolean;
  /**
   * 每格姿态 —— **三选一，互斥**（缺省 'none'）：
   * `mirror` 随机镜像 / `rotate4` 随机转 0/90/180/270 / `tileRotate` 方砖棋盘格隔块转 90°。
   * 它们描述"这一格是什么姿态"，不是三个独立开关；哪些值对哪种纹样可用由
   * `describe().overlayParams[kind]` 给（板条目前只有 `mirror`）。
   */
  pose?: 'none' | 'mirror' | 'rotate4' | 'tileRotate';
}

export interface IRMaterial {
  /** 内建质感 id；缺省 'generic' */
  base?: SurfaceBase;
  /**
   * 世界空间细节层（整体凹凸，"表面颗粒"那种糙）。
   * **不写 = 用基底类别的预设**（木是 scene 那套拉长的丝状噪声，石 / 金属 / 涂料
   * 共用同一套等向砂粒，织物与透明没有这一层）；写了就**逐项覆盖**，没写的项继续吃预设。
   * - `scale`：每米多少个噪声周期（木预设 30 / 其它 24）
   * - `amount`：强度，0 = 关（想关掉必须显式写 0）
   * - `aspect`：各向异性，木纹沿板长方向拉成丝而不是圆斑（木预设 `[0.2,1,1]`）
   */
  bump?: {
    scale?: number;
    amount?: number;
    aspect?: [number, number, number];
  };
  /** 程序化基底的数据部分（配色 / 一块料多大 / 专属参数） */
  surface?: IRSurface;
  /** 拼缝层（板条 / 方砖）。不给 = 不拼，就是这一块料铺满 */
  pattern?: IRPattern | null;
  /**
   * 整体凹凸层（§8.8 的 `unevennessNormalTexture*`）：世界空间噪声，三档旋钮
   * （缩放 / 旋转 / 强度）。它是 `bump`（内部频率）的产品化别名，不是第二层。
   */
  unevenness?: {
    /** 0~4，倍率：乘在基底的凹凸频率上 */
    scale?: number;
    /**
     * 绕竖直轴转 90°（`true`）/ 不转（`false`，缺省）。
     * 它只用来把木纹的丝状方向转过来 —— 噪声体转 37° 还是噪声，所以不给滑杆。
     * 旧字段 `rotation`（0~360 度）仍然接受，按最近的 90° 折算。
     */
    rotate90?: boolean;
    /** 0~4，倍率：乘在 bump.amount 上 */
    amount?: number;
  } | null;
  /**
   * 纹样层（§8.8 的 `overlayTexture*`）：UV 空间的印花样，和 `pattern` 共用一条通道。
   * - `texture`：'none' | 'stripe' | 'checker' | 'plank' | 'tile'
   * - `strength`：0~100，百分比（0 = 看不出）
   * - `rotate` / `mirror` / `rotate4` / `tileRotate`：姿态开关（整层 90° / 每格镜像 /
   *   每格随机转向 / 方砖按棋盘格隔一块转 90°）；
   *   和 `pattern` 里的同名项是同一件事，写哪边都行。
   */
  overlay?: {
    texture?: 'none' | 'stripe' | 'checker' | 'plank' | 'tile' | 'herringbone';
    strength?: number;
    /** 逐项工艺量（对应 legacy 面板的"纹 · xx"）：只有写了的才覆盖出厂值。
     *  每种纹样只认其中一部分 —— 板条认板长/板宽/错缝，方砖只认砖边，条纹只认条带宽。 */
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
    rotate?: boolean;
    /** 每格姿态（互斥）：'none' | 'mirror' | 'rotate4' | 'tileRotate' */
    pose?: 'none' | 'mirror' | 'rotate4' | 'tileRotate';
  } | null;
  /** 颜色贴图 id */
  map?: string | null;
  pbr?: {
    color?: string | number;
    tint?: 'multiply' | 'replace';
    roughness?: number;
    metalness?: number;
    normal?: { map: string; scale?: number; flipY?: boolean } | null;
    /**
     * glTF 的 ORM 打包图：R=AO / G=粗糙 / B=金属，一张图喂 three 的三个槽
     * （`aoMap.r` / `roughnessMap.g` / `metalnessMap.b`）。
     * 给了它，`roughness` / `metalness` 就退化成乘数（与 glTF 一致）。
     */
    orm?: { map: string; aoStrength?: number } | null;
    /** 独占的 AO 贴图；与 `orm` 同时给时以这条为准（只覆盖 AO 那一槽） */
    ao?: { map: string; strength?: number } | null;
    emissive?: { color?: string | number; map?: string | null; intensity?: number } | null;
    /**
     * 物理属性直映射 `MeshPhysicalMaterial`（§8.8）：给了任一项才升级成 physical，
     * 否则仍是 `MeshStandardMaterial`（少一段 shader 变体）。
     * 角度类（ anisotropyRotation ）单位是**度**（表格是这样写的），落库时转弧度。
     */
    clearcoat?: number;
    clearcoatRoughness?: number;
    sheen?: number;
    sheenColor?: string | number;
    sheenRoughness?: number;
    anisotropy?: number;
    anisotropyRotation?: number;
    specularIntensity?: number;
    specularColor?: string | number;
    /** 真透射：走 three 的 transmission（+1 遍全场景），必须显式 opt-in */
    transmission?: number;
    thickness?: number;
    attenuationColor?: string | number;
    ior?: number;
    /** 贴图层缩放倍率（0~4，乘在 texture.size 语义之上）与旋转（度） */
    textureScale?: number;
    textureRotation?: number;
    alpha?: 'opaque' | 'mask' | 'blend';
    alphaCutoff?: number;
    /**
     * 不透明度 0~1（glTF `baseColorFactor[3]`，磨砂灯罩 0.25 这类）。
     * **只在 `alpha:'blend'` 时生效** —— opaque/mask 的 alpha 通道本来就不参与混合。
     * 没有它，"透明的物件"只剩一个 blend 开关没有强度，会渲染成不透明的固有色。
     */
    opacity?: number;
    doubleSided?: boolean;
    /**
     * 玻璃专用：勾上后这块玻璃**挡光** —— 它在阴影贴图里按不透明遮挡体渲染，
     * 投影灯（太阳 / 开了投影的聚光 / 点光）的直射光穿不过去，后面的物体照不到。
     * 相机仍能看穿它（透明混合不变）。
     *
     * 挡不住的东西：半球光、环境光 / IBL、没开 `shadow` 的灯 —— 那些不走阴影贴图。
     * 阴影是二值的：勾上后投的是实心黑影，不是"透光率 x%"。
     */
    blockLight?: boolean;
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

/**
 * 资产级动画片段定义。clip 是 three 的 AnimationClip，和 geometry/texture 一样
 * 由调用者现场构造并移交引用；库不解析 GLB、也不 dispose 它（没有 GPU 资源）。
 * key 是资产内稳定 id（建议用 GLB 里的下标），name 只用于显示。
 */
export interface IRAnimationClip {
  key: string;
  clip: AnimationClip;
  name?: string;
}

/** 物件级播放状态：只存引用与参数，不存采样出来的矩阵/权重 */
export interface IRItemAnimation {
  clips: { clip: string; on?: boolean; loop?: boolean }[];
  speed?: number;
  /** 秒；给了就从这一时刻起播，用于进度条 seek */
  time?: number;
}

export interface IRAsset {
  /** v1 只支持 'mesh'；'skinned' 留 v2 */
  kind?: 'mesh';
  /** 这个资产可用的动画片段（所有实例共享同一批 clip 定义） */
  clips?: IRAnimationClip[];
  geometry: BufferGeometry;
  bounds?: [number[], number[]];
  slots?: number;
  /** 一个 UV 单位等于多少米；缺省由包围盒推断。`uv: 'box'` 时对内建材质不再生效 */
  uvMeters?: [number, number];
  /**
   * 几何自带哪一套 UV，默认 `'authored'`。
   *
   * - `'authored'`：`mesh.uv` 就是米制的（`uv × uvMeters` = 米）。调用者自己建的
   *   几何（地板/墙/盒子）属于这一类。
   * - `'box'`：`mesh.uv` 是**资产自己的摊平图**（GLB 常见：atlas 岛、任意尺度与朝向），
   *   它只对文件材质（`base:'generic'` + 贴图）有意义。内建材质改按顶点法线做
   *   **米制盒式投影**（构建期写进 `uv1`），完全不碰资产 UV —— 同一块料在柜门上
   *   和在茶几上一样大。
   */
  uv?: 'authored' | 'box';
  /** 该资产的源文件单位，覆盖 IR 的全局 units */
  units?: LengthUnit;
  /**
   * 该资产的源文件上方向，覆盖 IR 的全局 up。
   *
   * 库的世界是 Z-up。缺省 `'z'` = 源文件已经是 Z-up（不换轴）；
   * **GLB / glTF 必须写 `'y'`** —— 那是格式规范写死的轴向。
   */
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
  /**
   * 这件动画的节点树根。**每件必须独立一份**（同资产的两件不能共用 mixer），
   * 调用者负责 clone 并挂到 renderer.actors；库只借引用推进，不读结构、不 dispose。
   */
  animationRoot?: Object3D;
  /** 播放状态；必须有 animationRoot 才能真正驱动节点 */
  animation?: IRItemAnimation;
}

export type LightType = 'sun' | 'area' | 'point' | 'spot' | 'hemi';

export interface IRLight {
  /**
   * 稳定 id（可选）。**推荐给**：`setLights` 既认下标也认 id，用 id 寻址才不怕
   * "往场景中间插一件物件 / 插一盏灯"导致后面所有槽位整体漂移。
   *
   * 不要求全场景都写：没写 id 的槽位只能按下标寻址。id 在场景内必须唯一，
   * 重复的会被 `normalizeIR` 告警并降级成"这个槽位没有 id"（不会静默改名，
   * 因为改名会让调用者手里的 id 悄悄指向另一盏灯）。
   *
   * 与"灯是不是绑在物件上"无关：绑定是调用者的概念（把灯的 `pos`/`rot`
   * 从物件矩阵算出来再发 `setLights`），库只看见一个带 id 的扁平槽位。
   */
  id?: string;
  type: LightType;
  color?: string | number;
  /**
   * 相对强度：1.0 = 基准场景里的取值。
   *
   * **`0` 就是"这盏灯现在关着"**：槽位仍然占着（shader 里那一路灯还在），
   * 开灯只是把强度改回去，不重编译、不重建场景。这是有意的接口形态 ——
   * 想表达"关灯"不要删槽位、也不要用 `visible:false`（后者等于少一盏灯，会全场景重编译）。
   */
  intensity?: number;
  /** sun：方位角/仰角（度） */
  dir?: [number, number];
  /** area/point/spot：世界矩阵 */
  matrix?: ArrayLike<number>;
  /** area：宽高（米） */
  size?: [number, number];
  /** point/spot/area：世界坐标（米） */
  pos?: [number, number, number];
  /**
   * 朝向（弧度，**无 Z 滚转**）：spot 是 [rx, ry]（局部 -Z 先绕 X 再绕 Y）；
   * area 是 [rx, ry, rz]（欧拉 YXZ，三轴都能转）。
   *
   * spot 的 `target` 只作老场景的兼容输入；给了 rot 就以 rot 为准，
   * 灯对象内部的 target 永远由 rot 派生出来，不再是用户的控制手柄。
   */
  rot?: [number, number] | [number, number, number];
  /** spot 的照射目标点（老场景兼容；新场景用 rot） */
  target?: [number, number, number];
  distance?: number;
  decay?: number;
  /** spot：锥角（弧度）与半影 0~1 */
  angle?: number;
  penumbra?: number;
  /** hemi：天空色 / 地面色 */
  skyColor?: string | number;
  groundColor?: string | number;
  /**
   * sun / spot / point 允许投影；area / hemi 在 three 里不投影。缺省 `false`。
   *
   * 这是逐灯开关，运行时可用 `setLights({slots:[{slot, shadow}]})` 改。
   * 每盏投影灯 = 每帧多一趟全场景深度渲染（点光是 cube map = 6 趟），
   * 没有全局预算替你截断。`intensity:0` 的灯即便 `shadow:true` 也会冻结阴影贴图，不额外花钱。
   */
  shadow?: boolean;
}

export interface IRLights {
  /** 固定槽位；数量与 type 在 setScene 时定死。每槽可带稳定 `id` */
  slots: (IRLight | null)[];
  /** 阴影拟合中心；缺省取相机前方 */
  shadowFocus?: [number, number, number] | null;
}

/**
 * 程序化天空的形状。与 `core/imaging.ts` 的 `SkySpec` 结构相同，
 * 这里再写一遍是为了不让 IR 类型层依赖运行时模块（IR 是纯类型层）。
 */
export interface IRSky {
  zenith: string;
  horizon: string;
  /** 渐变带宽 0~1（越小越晴、越大越阴），缺省 0.35 */
  band?: number;
  /** 地平线以下的颜色，缺省 = horizon × 0.6 */
  ground?: string;
}

/** 底色：颜色 / 数值颜色 / 程序化天空。`'environment'` 与贴图只在 setRender 里给 */
export type IRBackground = string | number | IRSky;

export interface IREnv {
  preset?: string;
  intensity?: number;
  rotation?: number;
  exposure?: number;
  /**
   * 空场景处的显示物（缺省 '#000000'）。
   * 注意它会被调色的抬阴影抬起来一点：黑色经 ACES + lift 之后输出约 #0e0e0f，
   * 想要"纯黑"是做不到的（调色五系数调到中性可以）。
   *
   * 给 `{ zenith, horizon }` 就是程序化天空 —— 窗户是真的洞、能看见外面时才需要。
   */
  background?: IRBackground;
}

/**
 * 光的入口（窗口矩形）。体积雾要用它判断"这条视线上的雾有没有被阳光照到"——
 * 本质是一次解析的遮挡测试：从采样点朝太阳走，看是否穿过这个矩形。
 */
export interface IRFogAperture {
  /**
   * 窗口所在平面的法向轴，缺省 `'y'`。
   *
   * 世界是 Z-up：`'x'` / `'y'` 是**墙上的窗**（u 取水平轴、v 取高度 z），
   * `'z'` 是天窗 / 顶面开口（u = x、v = y，两个面内轴都是水平的）。
   */
  axis?: 'x' | 'y' | 'z';
  /** 平面在该轴上的坐标 */
  at?: number;
  /** 另外两轴的区间 [u0, u1, v0, v1]；u/v 的轴序由 axis 决定（见文档） */
  rect?: [number, number, number, number];
  /** 边缘过渡宽度（米），缺省 0.25；就是光锥斜边的"半影" */
  softness?: number;
}

/** 空气：体积雾与窗口光轴 */
export interface IRFog {
  /** 密度，0 = 关闭（缺省 0.012） */
  density?: number;
  /** 光轴增益，0 = 只留均匀雾（缺省 0.16） */
  shaftGain?: number;
  /** 均匀度 0~1：0 = 全是雾缕，1 = 实心（缺省 0.45） */
  uniform?: number;
  /** 空气本身的颜色，也就是远处糊成的那层灰（缺省 '#20242e'） */
  haze?: string | number;
  /** 参与计算的体积盒；缺省用场景包围盒 */
  box?: [[number, number, number], [number, number, number]] | null;
  /** 光从哪进来；缺省不投影光轴（等同 shaftGain = 0） */
  aperture?: IRFogAperture | null;
  /**
   * 挡光轴的实体（轴对齐盒，世界坐标，最多 8 个）。
   *
   * 光轴只认 `aperture` 那个窗口矩形：它回答"这个点连不连得通窗户"，回答不了
   * "中间有没有墙"。隔断、关着的门就在那条通道上，不登记进来光柱会直接穿过去。
   *
   * 为什么是盒子而不是阴影贴图：采样阴影贴图要在雾的片元着色器里多一个
   * `sampler2D`，实测在部分真实 GPU 上会让**整趟雾 pass 失效**（雾彻底消失，
   * 而 SwiftShader 上看不出来）。射线-盒求交是纯算术，各后端行为一致。
   * 代价是遮挡体要显式列出来，不像阴影贴图那样自动包含所有投影物。
   */
  blockers?: IRFogBlocker[] | null;
}

/** 光轴遮挡体：一个轴对齐盒 */
export interface IRFogBlocker {
  /** [min, max]，与 `box` / 场景几何同一套坐标（Z-up） */
  box?: [[number, number, number], [number, number, number]];
}

export interface IRAtmosphere {
  fog?: IRFog | null;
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
  atmosphere?: IRAtmosphere;
}
