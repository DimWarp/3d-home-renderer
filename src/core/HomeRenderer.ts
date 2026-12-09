import {
  ACESFilmicToneMapping, Box3, Color, DirectionalLight, Euler, Group, InstancedMesh, Matrix4, Mesh,
  PCFShadowMap, PMREMGenerator, PointLight, Quaternion, SRGBColorSpace, Scene, SpotLight, Vector3, VSMShadowMap,
  WebGLRenderer, type Camera, type Light, type Object3D, type Texture,
} from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { normalizeIR, type NormalizedIR, type Warning } from '../ir/normalize.js';
import type { IR } from '../ir/types.js';
import {
  applyAnimationPatch, buildAnimations, updateAnimations,
  type AnimationPatch, type AnimationStatus, type BuiltAnimations,
} from '../build/animations.js';
import {
  applyTransforms, buildScene, fitShadowToScene, type BuiltScene, type TransformPatch,
} from '../build/buildScene.js';
import { applyLights, type LightsPatch } from '../build/lights.js';
import { applyOverrides, applyPatch, type OverrideParams, type PatchOp } from '../build/patch.js';
import { createSurfaceBaker, type SurfaceBaker } from '../materials/surface/bake.js';
import { createEnvTexture, createSkyTexture } from '../env/preset.js';
import {
  applyImaging, backgroundKind, isTexture, resolveSky, writeImaging,
  DEFAULT_IMAGING, type BackgroundSpec, type ImagingParams, type ImagingPatch, type SkySpec,
} from './imaging.js';
import { createPipeline, DEFAULT_PIPELINE, type Pipeline, type PipelineParams } from '../pipeline/createPipeline.js';
import { RollWindow, type StatsOptions, type TimingSnapshot } from '../pipeline/timing.js';
import { DEFAULT_QUALITY, splitQuality, type QualityParams } from './quality.js';
import { describeLights, describeRenderer, type DescribeLight, type DescribeResult } from '../query/describe.js';

/** 渲染目标：自建上下文，或注入调用者已有的 three 渲染器 */
export type RenderTarget = HTMLCanvasElement | { canvas: HTMLCanvasElement; renderer: WebGLRenderer };

export interface HomeRendererOptions {
  /** IR 声明的单位。库内部统一米，只在入口换算一次 */
  units?: 'm' | 'mm' | 'cm';
  /** IR 声明的上方向。库的世界一律 Z-up，只在入口换算一次 */
  up?: 'y' | 'z';
  /** 管线参数覆盖，缺的沿用 DEFAULT_PIPELINE */
  pipeline?: Partial<PipelineParams>;
  /** 画质参数覆盖（像素比、阴影预算），缺的沿用 DEFAULT_QUALITY */
  quality?: Partial<QualityParams>;
  /** 成像参数覆盖（色调映射 / 曝光 / 背景 / 环境图），缺的沿用 DEFAULT_IMAGING */
  imaging?: Partial<ImagingParams>;
}

/** 一次 `setRender` 能收的全部键：三个参数集的并集（名字互不重叠） */
export type RenderPatch = Partial<PipelineParams & QualityParams & ImagingParams>;

/**
 * 渲染参数快照。`params` 里的键就是 `setRender` 能收的那些名字 ——
 * 导出与应用共用同一个命名空间，中间不做前缀转换。
 */
export interface RenderState {
  version: 1;
  params: Record<string, unknown>;
}

const PIPELINE_KEYS = new Set<string>(Object.keys(DEFAULT_PIPELINE));
const QUALITY_KEYS = new Set<string>(Object.keys(DEFAULT_QUALITY));
const IMAGING_KEYS = new Set<string>(Object.keys(DEFAULT_IMAGING));
const RENDER_KEYS = new Set<string>([...PIPELINE_KEYS, ...QUALITY_KEYS, ...IMAGING_KEYS]);

/** IR 只允许数值颜色（0xrrggbb），这里转成 '#rrggbb'。本来就行原样返回 */
const toBackground = (bg: string | number | object): string | object =>
  typeof bg === 'number' ? `#${(bg & 0xffffff).toString(16).padStart(6, '0')}` : bg;

let ltcReady = false;

/** 投影灯：太阳/聚光用 2D 贴图，点光用 cube map（6 遍）——代价高但确实能投影 */
const isShadowLight = (o: Object3D): o is DirectionalLight | SpotLight | PointLight =>
  (o as DirectionalLight).isDirectionalLight === true
  || (o as SpotLight).isSpotLight === true
  || (o as PointLight).isPointLight === true;

const isDrawableMesh = (o: Object3D): o is Mesh | InstancedMesh =>
  (o as Mesh).isMesh === true || (o as InstancedMesh).isInstancedMesh === true;

/** 只有这些变化会改变 pass 拓扑或缓冲尺寸，必须重建 composer */
const topologyKey = (p: PipelineParams): string => [
  p.bloomOn, p.fogOn, p.fogDensity > 0, p.aoStrength > 0,
  p.aoScale, p.fogScale, p.bloomScale, p.msaa,
].join('|');

/**
 * 渲染库主体。
 *
 * 当前进度：M1-6 —— 几何 + 材质 + 灯光 + IBL + 管线（AO / 雾与光轴 / 景深 /
 * 辉光 / 调色），render() 内部走 composer。
 */
export class HomeRenderer {
  readonly #target: RenderTarget;
  readonly #options: Required<Pick<HomeRendererOptions, 'units' | 'up'>>;

  #renderer: WebGLRenderer | null = null;
  #scene: Scene | null = null;
  #built: BuiltScene | null = null;
  /** 动画时间轴：节点树仍归调用者，这里只持有 mixer 与播放状态 */
  #animations: BuiltAnimations | null = null;
  /* 调用者的叠加层：常驻，不进场景，由管线在主链之后用干净深度单独画一遍 */
  readonly #overlay = new Group();
  /**
   * 调用者的场景对象挂载点：和 overlay 一样常驻，但**参与主场景语义**
   * （遮挡、阴影、stats.drawCalls、包围盒拟合）。
   *
   * 用来放"库 IR 表达不了、但必须和场景一起渲染"的对象，典型是带节点动画的
   * GLB：几何层级与 AnimationMixer 归调用者，库只负责挂载与渲染。
   * 不与 built.root 混在一起，是为了让 setScene 的所有权边界保持简单 ——
   * 这里面的对象库不读、不改、不 dispose，谁放谁清。
   */
  readonly #actors = new Group();
  #camera: Camera | null = null;

  #pipeline: Pipeline | null = null;
  #pipelineKey = '';
  #pipelineTopology = '';
  #pipelineParams: PipelineParams = { ...DEFAULT_PIPELINE };
  /**
   * 管线（composer 的各个 render target）当前是按多大建的：CSS 尺寸 + 像素比。
   *
   * 为什么不能只看 `canvas.width`：`setPixelRatio()` 自己就会把 canvas 改到新像素尺寸，
   * 于是"canvas 和 css×dpr 对不上"这个判断在改完 dpr 之后恒为 false ——
   * 管线永远收不到 setSize，所有 pass 的缓冲还停在旧分辨率上（画面变糊但不省时间）。
   * 所以尺寸要在这里记账，和"管线最后一次 setSize 用的是什么"比。
   */
  #pipelineSize = { w: 0, h: 0, dpr: 0 };

  #quality: QualityParams = { ...DEFAULT_QUALITY };
  /** 阴影节流的累积时间（秒） */
  #shadowAcc = 0;
  /** 最近 N 帧 render() 的壁钟耗时（毫秒），环形窗口 */
  #frameMs = new Float32Array(120);
  #frameAt = 0;
  #frameCount = 0;
  /* 分段统计里"不是 pass"的两段（M4-4）。shadow 在包住的 shadowMap.render 里记；
     resize 只在真的换尺寸那帧才有值，平时是空窗口 */
  readonly #shadowWin = new RollWindow();
  readonly #resizeWin = new RollWindow();
  /* 统计开关（M4-5）。**默认全关**：测量本身是调用者的选择，库不替他花这几十
     微秒（GPU 查询还有驱动开销）。关掉时窗口清空、stats 里读到的都是空值。
     期望值存这里，管线（重）建好后立刻同步给它 —— 开关要活过管线重建 */
  #statsOn = false;
  #statsGpu = false;

  #normalized: NormalizedIR | null = null;
  #boxMin = new Vector3();
  #boxMax = new Vector3();

  #baker: SurfaceBaker | null = null;
  #pmrem: PMREMGenerator | null = null;
  /** 成像参数的当前值（色调映射 / 曝光 / 背景 / 环境图 / 强度 / 旋转）。`setRender` 改它 */
  #imaging: ImagingParams = { ...DEFAULT_IMAGING };
  /** 已烘好的环境贴图（照明用）。只在环境图真的换了时重建 */
  #envTexture: Texture | null = null;
  /** 环境图的源图身份：`preset:名字` / `tex:uuid`，用来判断要不要重烘 */
  #envKey = '';
  /** 程序化天空生成的背景贴图 */
  #skyTexture: Texture | null = null;
  /** 天空参数的指纹，变了才重画那 13 万个像素 */
  #skyKey = '';
  /** 底色复用同一个 Color：这些接口可能每帧调，不该每帧 new */
  readonly #clearColor = new Color();

  #warnings: Warning[] = [];
  #disposed = false;
  /** 场景重建次数。拖动只写矩阵，这个数不能涨 */
  #rebuilds = 0;
  #interactive = false;

  constructor(target: RenderTarget, options: HomeRendererOptions = {}) {
    if (target == null) {
      throw new TypeError('HomeRenderer: 需要一个 canvas 或 { canvas, renderer }');
    }
    this.#target = target;
    this.#options = { units: options.units ?? 'm', up: options.up ?? 'z' };
    this.#pipelineParams = { ...DEFAULT_PIPELINE, ...(options.pipeline ?? {}) };
    const q = splitQuality(options.quality ?? {});
    this.#quality = { ...DEFAULT_QUALITY, ...q.quality };
    /* 构造时给的是"初始档位"，不产生告警噪声；非法值已在 splitQuality 里被 clamp */
    this.#pipelineParams = { ...this.#pipelineParams, ...q.pipeline };
    this.#imaging = { ...DEFAULT_IMAGING, ...(options.imaging ?? {}) };
  }

  get options(): Readonly<Required<Pick<HomeRendererOptions, 'units' | 'up'>>> {
    return this.#options;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /** 上一次 setScene 产生的告警（只读快照） */
  get warnings(): readonly Warning[] {
    return this.#warnings;
  }

  /**
   * 只读统计，供调用者决定要不要降档。
   *
   * `frame` 是**库自己这帧花了多少毫秒**（`render()` 的壁钟，窗口 120 帧）。
   * **默认统计关闭** —— 读到的 frame 全零、segments 为 null，先 `setStats({enabled:true})`。
   * 它不含"等垂直同步"和 GPU 真正画完的时间 —— 那是调用者 raf 间隔的事，
   * 库没有 raf，也不该假装有。要看端到端帧率就量自己 raf 的间隔。
   */
  get stats(): {
    items: number; meshes: number; materials: number; lights: number; triangles: number;
    textures: number; instances: number; groups: number;
    /** 动画物件数 / 正在播放的片段数 */
    animations: { items: number; active: number };
    drawCalls: number; rebuilds: number;
    /** 主缓冲的实际像素尺寸（= GPU 真正画的面积）。和 canvas.width 分叉就是 dpr 没传下去 */
    buffer: { width: number; height: number };
    frame: { last: number; p50: number; p95: number; max: number; samples: number };
    segments: TimingSnapshot | null;
  } {
    return {
      items: this.#built?.counts.items ?? 0,
      meshes: this.#built?.counts.meshes ?? 0,
      materials: this.#built?.materialCount() ?? 0,
      lights: this.#built?.counts.lights ?? 0,
      triangles: this.#built?.counts.triangles ?? 0,
      textures: this.#built?.counts.textures ?? 0,
      instances: this.#built?.counts.instances ?? 0,
      groups: this.#built?.counts.groups ?? 0,
      animations: {
        items: this.#animations?.count ?? 0,
        active: this.#animations?.active ?? 0,
      },
      drawCalls: this.#pipeline?.frame.calls ?? 0,
      rebuilds: this.#rebuilds,
      buffer: this.#pipeline?.buffer ?? { width: 0, height: 0 },
      frame: this.#statsOn ? this.#frameStats() : { last: 0, p50: 0, p95: 0, max: 0, samples: 0 },
      segments: this.#statsOn ? this.#segments() : null,
    };
  }

  /**
   * 帧耗时分段（M4-4）。键集随当时的 pass 链走，另有 shadow / resize 两个非 pass 段。
   * **分段之和是"库内提交"，不是 raf 间隔** —— 差的是 GPU 执行、等 vsync 和调用者
 * 自己的代码。GPU 列需要 EXT_disjoint_timer_query_webgl2（结果晚 1~2 帧）。
   * 统计关掉（`setStats({enabled:false})`）时这里不会走到 —— stats.segments 恒 null。
   */
  #segments(): TimingSnapshot | null {
    const t = this.#pipeline?.timing;
    if (!t) return null;
    return {
      gpu: t.gpu,
      frame: t.frame,
      passes: {
        shadow: { cpu: this.#shadowWin.snapshot(), gpu: null },
        resize: { cpu: this.#resizeWin.snapshot(), gpu: null },
        ...t.passes,
      },
      last: { segments: t.last.segments, submit: t.last.submit },
    };
  }

  /**
   * 能力清单。调用者据此生成 UI，不要两边各写一份滑杆表。
   *
   * `affects:'uniform'` 的项改完立刻生效且不重建 composer；
   * `regroup` 会重建整条 pass 链，UI 应该在松手后再提交。
   */
  describe(): DescribeResult {
    /* clip 元数据取自当前场景的 IR；UI 不必再解析 GLB 一遍 */
    const animations: Record<string, { key: string; name: string; duration: number; tracks: number }[]> = {};
    for (const [id, asset] of this.#normalized?.assets ?? []) {
      if (!asset.clips.length) continue;
      animations[id] = asset.clips.map((c) => ({
        key: c.key, name: c.name, duration: c.duration, tracks: c.tracks,
      }));
    }
    return describeRenderer(
      this.#pipelineParams, this.#quality, this.#imaging, animations, this.#describeLights(),
    );
  }

  /**
   * 灯槽的当前值（库坐标：米 / Z-up；锥角与方位仰角都是弧度/度，见 `LightSlotPatch`）。
   *
   * 为什么要从库读：`setLights` 之后调用者手里的初始值已经不是画面上那盏灯了
   * （mood 一类的驱动每帧都在改）。这里读的是 three 对象本身，所见即所得。
   */
  #describeLights(): ReturnType<typeof describeLights> {
    const built = this.#built;
    if (!built) return [];
    return describeLights(built.lights.map((e) => {
      if (!e) return null;
      const l = e.light as unknown as {
        intensity: number; color: Color;
        position: Vector3; quaternion: Quaternion;
        distance?: number; decay?: number;
        width?: number; height?: number;
        angle?: number; penumbra?: number;
        target?: { position: Vector3 };
      };
      const pos = (): [number, number, number] => [l.position.x, l.position.y, l.position.z];
      const value: DescribeLight['value'] = {
          intensity: l.intensity,
          color: `#${l.color.getHexString()}`,
          shadow: e.shadow,
        };
      if (e.type === 'point' || e.type === 'spot' || e.type === 'area') value.pos = pos();
      /* 朝向从 three 的 quaternion 读回来（原样是 setLights 写进去的那套），
         归一化到 −π..π 免得连续拖过 180° 后数字框里出现 10π 这种读数。 */
      const wrap = (v: number) => Math.atan2(Math.sin(v), Math.cos(v));
      const euler = new Euler().setFromQuaternion(l.quaternion, 'YXZ');
      if (e.type === 'spot') {
        value.rot = [wrap(euler.x), wrap(euler.y)];
        value.distance = l.distance ?? 0;
        value.decay = l.decay ?? 2;
        value.angle = l.angle ?? Math.PI / 6;
        value.penumbra = l.penumbra ?? 0;
      }
      if (e.type === 'area') {
        value.size = [l.width ?? 1, l.height ?? 1];
        value.rot = [wrap(euler.x), wrap(euler.y), wrap(euler.z)];
      }
      if (e.type === 'point') {
        value.distance = l.distance ?? 0;
        value.decay = l.decay ?? 2;
      }
      if (e.type === 'sun') {
        /* 方向 → 方位角/仰角（度），与 `LightSlotPatch.dir` 同口径。
           `directionFromAngles` 的逆：方位角 atan2(x, −y)，仰角 asin(z)（Z-up）。 */
        const d = e.dir ?? new Vector3(0, 0, 1);
        value.dir = [
          (Math.atan2(d.x, -d.y) * 180) / Math.PI,
          (Math.asin(Math.max(-1, Math.min(1, d.z))) * 180) / Math.PI,
        ];
      }
      return {
        slot: e.slot, id: e.id, type: e.type,
        castShadow: (e.light as { castShadow?: boolean }).castShadow === true,
        value,
      };
    }));
  }

  /** 全量快照：替换一切，旧 id 立刻失效 */
  setScene(ir: IR): readonly Warning[] {
    this.#assertAlive();
    const { ir: normalized, warnings } = normalizeIR(ir);
    this.#warnings = warnings;

    const renderer = this.#ensureRenderer();
    const scene = new Scene();
    scene.name = 'home-renderer';

    /* 基底烘焙器：懒建一次，整个渲染器生命周期复用（缓存跨 setScene 保留，
       换场景时同一个 oak 不必重烤）。 */
    this.#baker ??= createSurfaceBaker(renderer);
    const built = buildScene(normalized, (spec) => this.#baker!.bake(spec));
    /* 用当前这批 root/clip 建 mixer；节点树仍是调用者的对象 */
    const animations = buildAnimations(normalized, (w) => this.#warnings.push(w));
    scene.add(built.root);
    /* overlay 不进 scene：它在主链输出之后单独渲染（见 Pipeline.render），
       这样才拿得到"干净深度"，只被调用者自己放的深度代理遮挡。
       也因此换场景不用搬它 —— clear 碰不到，它自己也不属于任何场景。 */
    this.#overlay.name = 'h3d-overlay';
    this.#actors.name = 'h3d-actors';
    scene.add(this.#actors);

    /* 区域光要用 LTC 查找表（一次静态初始化，全局共享）。灯本身在 buildScene 里建，
       这样 setLights 才能按槽位寻址 —— 不用"场景里第几盏灯"那种会错位的位置寻址。 */
    if (!ltcReady) {
      RectAreaLightUniformsLib.init();
      ltcReady = true;
    }
    /* IR 给的是"这个场景的底子"，记进状态后由 #applyImaging 统一落地；
       之后 setRender 改的就是同一份状态，不会出现"setScene 一半、setRender 一半"的分裂。 */
    this.#imaging = {
      ...this.#imaging,
      environment: normalized.env.preset,
      environmentIntensity: normalized.env.intensity,
      environmentRotation: normalized.env.rotation,
      exposure: normalized.env.exposure,
      background: toBackground(normalized.env.background) as BackgroundSpec,
    };
    this.#applyImagingOn(renderer, scene);
    fitShadowToScene(built.root);

    // 场景包围盒：体积雾的体积盒缺省就用它。actors 参与场景语义，也要算进去
    built.root.updateMatrixWorld(true);
    this.#actors.updateMatrixWorld(true);
    const box = new Box3().setFromObject(built.root);
    if (this.#actors.children.length) box.union(new Box3().setFromObject(this.#actors));
    if (box.isEmpty()) {
      this.#boxMin.set(-1, -1, -1);
      this.#boxMax.set(1, 1, 1);
    } else {
      this.#boxMin.copy(box.min);
      this.#boxMax.copy(box.max);
    }

    this.#animations?.dispose();
    this.#built?.dispose();
    this.#scene?.clear();
    this.#animations = animations;
    this.#built = built;
    this.#scene = scene;
    this.#normalized = normalized;
    this.#rebuilds++;
    /* 空气参数是场景内容（IR.atmosphere）：换场景要把它们同步进管线参数，
       否则"拖完密度、导入一件家具"会悄悄回到旧浓度。 */
    this.#pipelineParams = {
      ...this.#pipelineParams,
      fogDensity: normalized.atmosphere.fog.density,
      fogShaft: normalized.atmosphere.fog.shaftGain,
      fogUniform: normalized.atmosphere.fog.uniform,
      /* IR 的 haze 可能是数值颜色（0xrrggbb），Color 两种都吃，但类型上收成字符串 */
      fogHaze: typeof normalized.atmosphere.fog.haze === 'number'
        ? `#${(normalized.atmosphere.fog.haze & 0xffffff).toString(16).padStart(6, '0')}`
        : normalized.atmosphere.fog.haze,
    };
    this.#pipeline = null;          // 场景换了，旧管线连的树已经不在
    this.#pipelineKey = '';
    /* 新场景的灯与物件是新的：当前档位（阴影预算/高度门槛/像素比）要重新落一遍。
       不落的话换场景就等于"悄悄回到默认画质"。 */
    this.#applyQuality();
    return warnings;
  }

  /** 相机归调用者，库只负责用 */
  setCamera(camera: Camera): void {
    this.#assertAlive();
    this.#camera = camera;
  }

  /**
   * 灯的运行时通道：改强度 / 颜色 / 位置 / 朝向 / 锥角。**只写 uniform 级的灯属性**，
   * 不重建场景、不重编译材质。
   *
   * 关灯的正确写法是 `intensity: 0`（IR 里声明、运行时改都一样）：
   * 槽位还在，开回来只是改一个数值；`visible = false` 会把灯从光照列表剔除，
   * 效果与"少一盏灯"完全一样，同样触发全场景重编译。零强度的灯还会把阴影贴图冻住，
   * 它不投影，也不该每帧再画一遍。
   *
   * **不能改的**：灯的数量与 `type` —— three 把它们编译进 shader 的
   * `NUM_*_LIGHTS`。要换类型只能重新 `setScene`。
   * `shadow`（逐灯投影）可以运行时改：three 在渲染时按 `castShadow` 收集阴影灯。
   *
   * 库不认识"灯具"：灯罩发亮（材质自发光）、真正照亮场景（这里）、灯的世界位置
   * （调用者从模型矩阵算）是三件独立的事，在调用者的"开灯"操作里各发一条即可。
   */
  setLights(patch: LightsPatch): readonly Warning[] {
    this.#assertAlive();
    const built = this.#built;
    const warnings = applyLights(built, patch, (w) => this.#warnings.push(w));
    if (!built) return warnings;

    if (built.shadowDirty) {
      built.shadowDirty = false;
      /* 全局开关也要抬一下：hz 节流下 autoUpdate=false，只给单盏灯置 needsUpdate 不够 */
      if (this.#renderer) this.#renderer.shadowMap.needsUpdate = true;
    }
    /* 雾色与光轴用的是太阳快照：改了太阳不通知管线，会变成"太阳暖了，空气里那束还是旧的" */
    this.#pipeline?.setSun(built.sun);
    return warnings;
  }

  /**
   * 叠加层：调用者往里放自己的 three 对象（选中线框、光标指示、测量标尺……）。
   *
   * 为什么需要它：场景是库私有的，调用者没有别的办法把东西塞进渲染树；
   * 而"选中框"这类东西必须和场景一起过相机，用 DOM 只能画平面框。
   *
   * 契约：
   * - 库只负责**渲染**，不读、不改、不 dispose 里面的对象。谁放谁清。
   * - **不在主场景里**：主链输出到画布之后，清掉深度再单独画一遍。所以它
   *   不被场景几何遮挡，也不吃 AO/雾/辉光/调色。想在"只被自身遮挡"的半途，
   *   自己放一个 `colorWrite:false` 的同几何深度代理（renderOrder 更小）。
   * - 换场景不用挪：它不属于任何场景，`setScene` 碰不到它，内容原样保留 ——
   *   旧 id 可能失效，调用者自己清。
   * - 不参与包围盒统计与阴影相机拟合，不进 `stats.meshes`。
   * - 渲染时仍会记进 `stats.drawCalls`（renderer.info 是全局计数），所以
   *   验收里的 draw call 预算要把它算进去。
   * - 想让它永远压在其他提示上面，自己设 `depthTest:false` 和 `renderOrder`；
   *   库不替调用者决定层级。
   */
  get overlay(): Group {
    this.#assertAlive();
    return this.#overlay;
  }

  /**
   * 场景对象挂载点（与 overlay 的区别见字段注释）：参与遮挡、阴影与 draw call 统计，
   * 也会进场景包围盒；但**不进** `stats.meshes/triangles/items`（那是 IR 的账）。
   *
   * 契约与 overlay 相同：库只挂载与渲染，不读、不改、不 dispose；
   * `setScene` 时整体挪到新场景，调用者要在换场景前清掉自己的旧对象。
   */
  get actors(): Group {
    this.#assertAlive();
    return this.#actors;
  }

  /** 是否处于交互预览。拖动过程里调用者驱动 raf，库只写矩阵 */
  get interactive(): boolean {
    return this.#interactive;
  }

  /**
   * 高频变换通道：只改已有物件的矩阵，不重建场景、不重编译材质。
   *
   * 矩阵用 IR 坐标（米 / Z-up），列主序；库内部会乘回资产的 units/up 修正。
   * 未知 id / 坏矩阵只写 warnings，不抛异常——拖动时调用者可能拿着过期 id。
   */
  setTransforms(patches: readonly TransformPatch[]): readonly Warning[] {
    this.#assertAlive();
    const warnings = applyTransforms(this.#built, patches);
    if (warnings.length) this.#warnings.push(...warnings);
    return warnings;
  }

  /**
   * 低频结构变更：换槽位材质、改材质参数、显隐。**不重建场景**。
   *
   * 和另外两条通道的分工：
   *   `setScene`      换一整个场景（几何、灯光、管线全部重来）
   *   `patch`         改材质 / 显隐（结构性，但只动受影响的 Mesh）
   *   `setTransforms` 只写矩阵（高频，拖动时每帧调）
   *
   * 材质参数只写 uniform，不重建材质、不重编译着色器 —— 滑杆可以实时拖。
   * 换槽位材质会新建材质实例，按 (物件, 槽位, 描述符) 缓存，来回切不重复建；
   * 被换下来的旧材质不立即释放（可能还被别的物件共享），统一在 setScene/dispose 时清。
   *
   * 未知 id / 不认识的 op / 基底没有的参数只写 warning，不抛异常。
   */
  patch(ops: readonly PatchOp[]): readonly Warning[] {
    this.#assertAlive();
    const warnings = applyPatch(this.#built, ops, (w) => this.#warnings.push(w));
    /* 「阻挡光源」动了 castShadow，阴影贴图要重画。hz 节流下 autoUpdate=false，
       不置位就得等下一个节拍（setLights 走的是同一条 `shadowDirty` 路）。 */
    const built = this.#built;
    if (built?.shadowDirty) {
      built.shadowDirty = false;
      if (this.#renderer) this.#renderer.shadowMap.needsUpdate = true;
    }
    return warnings;
  }

  /**
   * 逐实例参数覆盖：颜色 / 粗糙度 / 金属度。**不拆组、不重建、不重编译**。
   *
   * 语义是"整件"——一个实例只有一个颜色，多槽物件的所有槽一起变。
   * 想只改某一个槽，用 `patch({op:'materials'})` 换那一槽的描述符。
   *
   * 传 `null` 表示回到材质描述符里的原值（不是"清空"）：颜色回白时请显式给原色。
   */
  setOverrides(list: readonly { id: string; params?: OverrideParams }[]): readonly Warning[] {
    this.#assertAlive();
    return applyOverrides(this.#built, list, (w) => this.#warnings.push(w));
  }

  /**
   * 动画运行时通道：改"谁在什么时候播哪段"，不重建场景。
   *
   * clip 集合在 `setScene` 时定死（与灯的类型/数量同理）；这里只能选、播、停、
   * 改循环/速度/时间。`clip` 省略或 null 表示控制该物件的全部片段。
   * 未知 id / clip 只告警不抛。`render(0)` 冻结时间轴。
   *
   * 播放语义（`on` 是目标状态，不是"播放一次"的按钮）：
   * - `on:true`：没在播就从 0 起播；正在播则保持进度不变（幂等）。
   * - `on:false`：停止并把时间归零，再开从头来。
   * - `loop:false`（LoopOnce）：播完停在末帧（clamp），仍算 `on`；再发一次
   *   `on:false` → `on:true` 即重播。之后把 `loop` 改回 true 也会从 0 续播。
   */
  setAnimations(patches: readonly AnimationPatch[]): readonly Warning[] {
    this.#assertAlive();
    return applyAnimationPatch(this.#animations, patches, (w) => this.#warnings.push(w));
  }

  /** 当前动画状态快照（只读）：每件正在播哪些片段、速度、mixer 时间 */
  get animations(): readonly AnimationStatus[] {
    this.#assertAlive();
    return this.#animations?.status() ?? [];
  }

  /** 调试口：内建灯的运行时快照。示例的验收脚本要断言"投影真的开着"，
   *  而灯对象是库私有的 —— 从外面只能看到"画面不对"，看不到为什么。 */
  get lightsDebug(): readonly {
    slot: number; id: string | null; type: string; visible: boolean; castShadow: boolean; intensity: number;
    position: [number, number, number]; shadowMap: number | null;
    shadowAutoUpdate: boolean | null; shadowNeedsUpdate: boolean | null;
  }[] {
    this.#assertAlive();
    const built = this.#built;
    if (!built) return [];
    return built.lights.map((e) => {
      if (!e) return null;
      const l = e.light as Light & {
        shadow?: { map?: { width: number } | null; autoUpdate: boolean; needsUpdate: boolean };
      };
      return {
        slot: e.slot,
        id: e.id,
        type: e.type,
        visible: l.visible,
        castShadow: (l as { castShadow?: boolean }).castShadow ?? false,
        intensity: (l as { intensity?: number }).intensity ?? 0,
        position: [l.position.x, l.position.y, l.position.z] as [number, number, number],
        shadowMap: l.shadow?.map ? l.shadow.map.width : null,
        shadowAutoUpdate: l.shadow ? l.shadow.autoUpdate : null,
        shadowNeedsUpdate: l.shadow ? l.shadow.needsUpdate : null,
      };
    }).filter((x): x is NonNullable<typeof x> => x !== null);
  }

  /** 拖动开始：库进入轻量模式，调用者每帧 setTransforms 即可 */
  beginInteractive(): void {
    this.#assertAlive();
    this.#interactive = true;
  }

  /** 拖动结束：重新贴合阴影相机；不重建场景 */
  endInteractive(): void {
    if (this.#disposed || !this.#interactive) return;
    this.#interactive = false;
    if (this.#built) fitShadowToScene(this.#built.root);
  }

  /**
   * **唯一的渲染参数入口**。参数名与 `describe().params[].key` 完全一致（不带前缀），
   * 全部参数见 docs/render-params.md。
   *
   * 内部按每个键的 `affects` 自动分流：uniform 级的只改一个值，拓扑级的重建 composer。
   * 调用者不需要知道某个键原来属于 `setPipeline` 还是 `setQuality`。
   *
   * 三类键混在一起收：
   * - 管线（`aoStrength` / `bloom` / `dofFocus` / `msaa` / 调色五系数…）
   * - 画质（`dprCap` / `shadow*`）
   * - 成像（`toneMapping` / `exposure` / `background` / `environment`…）
   *
   * 坏值逐项跳过并告警，不影响同一批里别的键（**不是整批否决**：手写 JSON 里
   * 一个拼写错误不该让整份设置失效）。
   */
  /**
   * 光轴遮挡体（世界坐标的轴对齐盒，`[min, max]`）。
   *
   * 门开了、墙拆了这类运行时变化走这里 —— 不用重建管线，也不用改 IR。
   * 传 `null` 或空数组等于"什么都不挡"。最多 8 个，超出的忽略。
   * 语义是"从这一点朝太阳看，通道上有没有东西"，所以盒子不需要精确包住墙体：
   * 挡住光的那一面在正确位置就够了。
   */
  setRender(patch: RenderPatch): readonly Warning[] {
    this.#assertAlive();
    const warnings: Warning[] = [];
    if (!patch || typeof patch !== 'object') return warnings;

    const pipeline: Record<string, unknown> = {};
    const quality: Record<string, unknown> = {};
    const imaging: Record<string, unknown> = {};
    const unknown: string[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (PIPELINE_KEYS.has(k)) pipeline[k as keyof PipelineParams] = v;
      else if (QUALITY_KEYS.has(k)) quality[k as keyof QualityParams] = v;
      else if (IMAGING_KEYS.has(k)) imaging[k as keyof ImagingParams] = v;
      else unknown.push(k);
    }
    if (unknown.length) {
      warnings.push({
        code: 'RENDER_UNKNOWN_KEY',
        path: 'setRender',
        message: `不认识的渲染参数：${unknown.join(' / ')}（合法名字见 describe().params）`,
      });
    }

    if (Object.keys(imaging).length) {
      /* 成像参数可能带贴图（环境图 / 背景），换图要重烘一次 */
      const prevTone = this.#imaging.toneMapping;
      warnings.push(...applyImaging(this.#imaging, imaging as ImagingPatch, () => {}));
      /* 可调曲线那一趟 pass 只在 custom 时存在 —— 拓扑变了，管线得重建 */
      if (this.#imaging.toneMapping !== prevTone) {
        this.#pipeline?.dispose();
        this.#pipeline = null;
        this.#pipelineKey = '';
      }
      this.#applyImagingOn(this.#renderer, this.#scene);
    }
    if (Object.keys(quality).length) {
      const split = splitQuality(quality as Partial<QualityParams>);
      warnings.push(...split.warnings);
      if (Object.keys(split.pipeline).length) this.#applyPipeline(split.pipeline);
      if (Object.keys(split.quality).length) {
        this.#quality = { ...this.#quality, ...split.quality };
        this.#applyQuality();
      }
    }
    if (Object.keys(pipeline).length) this.#applyPipeline(pipeline as Partial<PipelineParams>);

    this.#warnings.push(...warnings);
    return warnings;
  }

  /** 当前管线参数（只读快照，改它不生效） */
  get pipeline(): Readonly<PipelineParams> {
    return { ...this.#pipelineParams };
  }

  /** 当前画质档位（只读快照） */
  get quality(): Readonly<QualityParams> {
    return { ...this.#quality };
  }

  /** 当前成像参数（只读快照）。"现在画面底子到底是什么样"以它为准，不要从 three 反查 */
  get imaging(): Readonly<ImagingParams> {
    return { ...this.#imaging };
  }

  /**
   * 导出当前渲染参数。**每次现算，不缓存** —— 这是"重复导入导出不累积脏数据"的保证：
   * 库里没有一份会越攒越多的 state 字典，删掉的场景物件不会在快照里留下痕迹。
   *
   * 不含派生参数（`dofFocus` 跟相机走）与贴图类值（`Texture` 不能进 JSON）：
   * 它们是**不导出**，应用时等价于**不动**，所以不需要占位标记。跳过了哪些贴图参数
   * 会以告警形式进 `warnings`，不会静默放过。
   */
  getRenderState(): RenderState {
    this.#assertAlive();
    const params: Record<string, unknown> = {};
    const skipped: string[] = [];

    for (const k of Object.keys(DEFAULT_PIPELINE) as (keyof PipelineParams)[]) {
      if (k === 'dofFocus') continue;          // 派生值，存了也会被覆盖
      const v = this.#pipelineParams[k];
      params[k] = Array.isArray(v) ? [...v] : v;
    }
    for (const k of Object.keys(DEFAULT_QUALITY) as (keyof QualityParams)[]) {
      params[k] = this.#quality[k];
    }
    for (const [k, v] of Object.entries(this.#imaging)) {
      if (isTexture(v)) { skipped.push(k); continue; }
      params[k] = typeof v === 'object' && v !== null ? { ...v } : v;
    }
    if (skipped.length) {
      this.#warnings.push({
        code: 'STATE_UNSERIALIZABLE',
        path: 'getRenderState',
        message: `${skipped.join(' / ')} 是贴图，没法写进 JSON，已跳过（恢复时保持当前值）`,
      });
    }
    return { version: 1, params };
  }

  /**
   * 应用一份渲染参数快照。**逐项应用**：认得的键生效，认不得的跳过并告警。
   *
   * 与 `setRender` 的区别只在调用者的意图，不在语义：两者都是"给什么改什么"。
   * 要"恢复存档且不留残留"，显式两步：`resetRenderState()` → `setRenderState(s)`。
   * 不做一个"猜这次是不是恢复"的开关。
   */
  setRenderState(state: RenderState): readonly Warning[] {
    this.#assertAlive();
    const warnings: Warning[] = [];
    if (!state || typeof state !== 'object') {
      warnings.push({
        code: 'STATE_BAD_VALUE', path: 'setRenderState',
        message: `快照得是一个对象，收到 ${String(state)}，整份已忽略`,
      });
      this.#warnings.push(...warnings);
      return warnings;
    }
    const src = (state as { params?: unknown }).params;
    if (!src || typeof src !== 'object') {
      warnings.push({
        code: 'STATE_BAD_VALUE', path: 'setRenderState',
        message: '快照缺 params 对象，整份已忽略',
      });
      this.#warnings.push(...warnings);
      return warnings;
    }
    if (state.version !== 1) {
      warnings.push({
        code: 'STATE_BAD_VERSION', path: 'setRenderState',
        message: `快照版本 ${String(state.version)} 不是 1：按认识的字段尽量应用，认不得的忽略`,
      });
    }

    const patch: Record<string, unknown> = {};
    const unknown: string[] = [];
    const derived: string[] = [];
    for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
      if (!RENDER_KEYS.has(k)) { unknown.push(k); continue; }
      if (k === 'dofFocus') { derived.push(k); continue; }
      patch[k] = v;
    }
    if (unknown.length) {
      warnings.push({
        code: 'STATE_UNKNOWN_KEY', path: 'setRenderState',
        message: `快照里有当前版本不认识的参数：${unknown.join(' / ')}，已忽略`,
      });
    }
    if (derived.length) {
      warnings.push({
        code: 'STATE_DERIVED', path: 'setRenderState',
        message: `${derived.join(' / ')} 是派生参数（跟相机走），快照里不该有它，已忽略`,
      });
    }
    warnings.push(...this.setRender(patch as RenderPatch));
    return warnings;
  }

  /** 全部渲染参数回出厂值。与 `setRenderState` 配合就是"干净地恢复一份存档" */
  resetRenderState(): readonly Warning[] {
    this.#assertAlive();
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(DEFAULT_PIPELINE)) {
      if (k === 'dofFocus') continue;
      params[k] = Array.isArray(v) ? [...v] : v;
    }
    for (const [k, v] of Object.entries(DEFAULT_QUALITY)) params[k] = v;
    for (const [k, v] of Object.entries(DEFAULT_IMAGING)) params[k] = v;
    return this.setRenderState({ version: 1, params });
  }

  /**
   * 管线参数落值（内部）。只做合并，没传的沿用当前值。
   *
   * 只改 uniform 级的（光圈、弥散、对焦、AO/辉光强度、调色五系数）时是即时的，
   * 不重建 buffer。改 pass 拓扑（开关 AO/雾/辉光、改缓冲比例）才重建 composer。
   * 对外的入口是 `setRender` —— 这里不对调用者开放，免得又多一条要知道参数归属的路。
   */
  #applyPipeline(patch: Partial<PipelineParams>): void {
    const next = { ...this.#pipelineParams, ...patch };
    this.#pipelineParams = next;
    if (this.#pipeline && topologyKey(next) === this.#pipelineTopology) {
      this.#pipeline.setParams(patch);
      return;
    }
    this.#pipeline?.dispose();
    this.#pipeline = null;
    this.#pipelineKey = '';
  }

  /**
   * 性能统计开关（M4-5）。**统计默认关闭**——测量是调用者的选择，库不替他花
   * CPU/GPU（GPU 查询有驱动侧开销）。要分段数据先 `setStats({ enabled: true })`：
   *
   * - `enabled:true/false` —— CPU 全套开/停（停：`stats.frame` 归零、
   *   `stats.segments` 回 null，所有窗口清空；重开后从零开始积累）
   * - `gpu:true/false` —— GPU 计时查询开/停（停：驱动开销归零，CPU 分段照常）
   *
   * 开关是期望值：管线重建（换场景/换相机）后仍生效。
   */
  setStats(opts: StatsOptions): void {
    this.#assertAlive();
    if (opts.enabled !== undefined && opts.enabled !== this.#statsOn) {
      this.#statsOn = opts.enabled;
      if (!opts.enabled) {
        /* 清空：关着的时候窗口必须是空的，重开不给旧样本污染分位数 */
        this.#frameCount = 0;
        this.#shadowWin.reset();
        this.#resizeWin.reset();
      }
    }
    if (opts.gpu !== undefined) this.#statsGpu = opts.gpu;
    this.#pipeline?.setStats(opts);
  }

  /** 由调用者的 raf 驱动。dt 单位秒（M1 暂未消费，留给内部微动） */
  render(dt = 0): void {
    if (this.#disposed) return;
    const renderer = this.#renderer;
    const scene = this.#scene;
    const camera = this.#camera;
    if (!renderer || !scene || !camera) return;

    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;

    const canvas = renderer.domElement;
    const w = canvas.clientWidth || canvas.width;
    const h = canvas.clientHeight || canvas.height;
    /* 和"管线最后一次 setSize 的样子"比，而不是和 canvas 比 —— 见 #pipelineSize 的注释：
       改 dprCap 时 three 已经把 canvas 改到新尺寸了，跟 canvas 比会漏掉这一次 resize。 */
    const dpr = renderer.getPixelRatio();
    const resized = w > 0 && h > 0 && (
      this.#pipelineSize.w !== w || this.#pipelineSize.h !== h
      || Math.abs(this.#pipelineSize.dpr - dpr) > 1e-6);
    if (resized) {
      const r0 = performance.now();
      renderer.setSize(w, h, false);
      if (this.#statsOn) this.#resizeWin.push(performance.now() - r0);
    }

    // 场景或相机换了要重建管线（RenderPass 持有它们的引用）
    const key = `${(scene as unknown as { uuid: string }).uuid}|${(camera as unknown as { uuid: string }).uuid}`;
    if (this.#pipeline && key !== this.#pipelineKey) {
      this.#pipeline.dispose();
      this.#pipeline = null;
    }
    if (!this.#pipeline) {
      const ir = this.#normalized;
      this.#pipeline = createPipeline(renderer, {
        scene,
        camera,
        fog: ir?.atmosphere.fog ?? {
          density: 0, shaftGain: 0, uniform: 0.45, haze: '#20242e', box: null, aperture: null, blockers: [],
        },
        boxMin: this.#boxMin,
        boxMax: this.#boxMax,
        sun: this.#built?.sun ?? null,
        customTone: this.#imaging.toneMapping === 'custom',
        near: (camera as unknown as { near?: number }).near ?? 0.1,
        far: (camera as unknown as { far?: number }).far ?? 200,
      }, this.#pipelineParams);
      /* 开关期望值同步给新管线（管线重建后窗口本来就是空的，这里只同步开关位） */
      this.#pipeline.setStats({ enabled: this.#statsOn, gpu: this.#statsGpu });
      this.#pipelineKey = key;
      this.#pipelineTopology = topologyKey(this.#pipelineParams);
      /* 新管线是按当前尺寸建的（createPipeline 自己读 renderer.getSize 与像素比），记账 */
      this.#pipelineSize = { w, h, dpr };
    } else if (resized) {
      this.#pipeline.setSize(w, h);
      this.#pipelineSize = { w, h, dpr };
    }

    /* 阴影节流：影子本来就软，慢半拍肉眼几乎看不出，成本直接降到 hz/帧率。
       dt=0（冻结出图）不推进累加器，阴影就停在上一状态 —— 正是想要的。 */
    const hz = this.#quality.shadowUpdateHz;
    if (hz > 0) {
      renderer.shadowMap.autoUpdate = false;
      this.#shadowAcc += Math.max(0, dt);
      if (this.#shadowAcc >= 1 / hz) {
        this.#shadowAcc = 0;
        renderer.shadowMap.needsUpdate = true;
      }
    } else {
      renderer.shadowMap.autoUpdate = true;
    }


    // 内部时间同时交给动画与管线（雾的漂移）：render(0) 表示"画一帧但不推进"，
    // 用于出图与冻结测试。上限 0.1s，防止切标签页回来时雾/动画跳一下。
    updateAnimations(this.#animations, dt);
    /* render(0) 冻结：dt 上限 0.1s，防切标签页回来时雾/动画跳一下。
       overlay 一起交给管线，在主链之后单独画（干净深度，只受自遮挡）。 */
    this.#pipeline.render(Math.min(Math.max(dt, 0), 0.1), this.#overlay);

    if (t0 && this.#statsOn) this.#pushFrame(performance.now() - t0);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#pipeline?.dispose();
    this.#pipeline = null;
    this.#animations?.dispose();
    this.#animations = null;
    this.#built?.dispose();
    this.#scene?.clear();
    this.#normalized = null;
    this.#baker?.dispose();
    this.#baker = null;
    this.#envTexture?.dispose();
    this.#skyTexture?.dispose();
    this.#skyTexture = null;
    this.#pmrem?.dispose();
    this.#renderer?.dispose();
    this.#renderer = null;
    this.#scene = null;
    this.#built = null;
    this.#camera = null;
  }

  /* ── 内部 ───────────────────────────────────────── */

  #assertAlive(): void {
    if (this.#disposed) throw new Error('HomeRenderer: 实例已 dispose');
  }

  /** 一帧 render() 的壁钟耗时（毫秒）。窗口满了覆盖最旧的 */
  #pushFrame(ms: number): void {
    this.#frameMs[this.#frameAt] = ms;
    this.#frameAt = (this.#frameAt + 1) % this.#frameMs.length;
    this.#frameCount = Math.min(this.#frameCount + 1, this.#frameMs.length);
  }

  #frameStats(): { last: number; p50: number; p95: number; max: number; samples: number } {
    const n = this.#frameCount;
    if (n === 0) return { last: 0, p50: 0, p95: 0, max: 0, samples: 0 };
    const last = this.#frameMs[(this.#frameAt - 1 + this.#frameMs.length) % this.#frameMs.length]!;
    const arr = Array.from(this.#frameMs.subarray(0, n)).sort((a, b) => a - b);
    const at = (q: number): number => arr[Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))))]!;
    return { last, p50: at(0.5), p95: at(0.95), max: arr[n - 1]!, samples: n };
  }

  /**
   * 把当前画质档位落到渲染器 / 灯 / 物件上。
   *
   * 三件事，都不重建场景：
   * 1. 像素比上限（填充率的第一杀手）；
   * 2. 投影灯的预算与贴图尺寸（每盏投影灯 = 一趟全场景 pass）；
   * 3. 物件的投影资格（高度门槛；距离门槛在 render 里按相机算）。
   */
  #applyQuality(): void {
    const q = this.#quality;
    const renderer = this.#renderer;

    /* PCF（硬边但便宜）↔ VSM（宽半影，多两遍模糊）。r187 已废弃 PCFSoftShadowMap，
       VSM 是唯一能做出 sense 那种柔和半影的类型。切类型要让所有灯的 map 重建。 */
    if (renderer) {
      const wantType = q.shadowAlgorithm === 'vsm' ? VSMShadowMap : PCFShadowMap;
      if (renderer.shadowMap.type !== wantType) {
        renderer.shadowMap.type = wantType;
        renderer.shadowMap.needsUpdate = true;
      }
      /* 绝对值：拖到多少就是多少（缓冲 = CSS × 这个数）。不再跟设备 dpr 取 min，
         也没有"0 = 跟随设备"的特例 —— 绝对值下 0 没有意义，范围由 setRender 夹到 0.25~2。
         面板上的数与缓冲尺寸一一对应，不再和一个隐藏的 dpr 相乘。 */
      const want = Math.max(0.05, q.dprCap);
      if (Math.abs(renderer.getPixelRatio() - want) > 1e-6) {
        /* setPixelRatio 只改内部比例，不动 canvas.width —— 所以下一帧 render 的
           "像素尺寸对不上"判断会成立，自动走一次 setSize（不用在这里手动置 0）。 */
        renderer.setPixelRatio(want);
      }
    }

    const root = this.#built?.root;
    if (!root) return;

    /* ── 灯：逐灯投影开关 + 贴图尺寸 ──
       没有全局预算：是否投影由每盏灯的 `shadow`（setLights 可改）决定，
       这里只负责让贴图尺寸/频率跟着画质档位走。 */
    root.traverse((o) => {
      if (!isShadowLight(o)) return;
      const l = o;
      const on = l.userData.h3dShadowWanted === true;
      l.castShadow = on;
      if (!on) return;
      /* 方向光的影子铺满整个场景，尺寸就是调用者要的那个值（升降都生效）；
         聚光照亮范围小，抬它没有意义，只做上限。 */
      const base = typeof l.userData.h3dShadowSize === 'number' ? l.userData.h3dShadowSize : 2048;
      const isSun = (l as DirectionalLight).isDirectionalLight === true;
      const target = isSun ? q.shadowSize : Math.min(base, q.shadowSize);
      /* 超过 GPU 上限时 three 会静默退化（或直接失败）：提前夹住 */
      const caps = this.#renderer?.capabilities;
      const size = caps?.maxTextureSize ? Math.min(target, caps.maxTextureSize) : target;
      if (l.shadow.mapSize.x !== size || l.shadow.mapSize.y !== size) {
        l.shadow.mapSize.set(size, size);
        /* 旧 map 必须显式释放并置空：three 只在 map 为 null 时按新尺寸重建 */
        l.shadow.map?.dispose();
        l.shadow.map = null;
      }
      /* 半影半径两种模式都用：PCF 拿它放大采样核（硬边被摊成几档），
         VSM 拿它当高斯半径。以前只在 VSM 下写，于是"先在 VSM 下调大半径、再切回 PCF"
         半径还留着继续生效 —— UI 说它依赖柔化，其实不依赖。 */
      l.shadow.radius = q.shadowRadius;
      /* blurSamples 只有 VSM 用：两遍可分离高斯，8 已经足够平滑 */
      if (q.shadowAlgorithm === 'vsm') l.shadow.blurSamples = 8;
    });

    /* ── 物件：IR 想让它投影、材质又没否决，就投。
       不做"高度/距离门槛"：家装场景没有远景，把远处的墙和天花板排除掉省不了多少，
       却会让"远墙没影子"这种问题变成调参问题。要省就把那几盏灯的 shadow 关掉。 ── */
    root.traverse((o) => {
      if (!isDrawableMesh(o)) return;
      const mesh = o;
      const on = mesh.userData.h3dCastShadow === true && mesh.userData.h3dMatNoShadow !== true;
      if (mesh.castShadow !== on) mesh.castShadow = on;
    });

    if (renderer) renderer.shadowMap.needsUpdate = true;
  }

  #ensureRenderer(): WebGLRenderer {
    if (this.#renderer) return this.#renderer;

    const { canvas, renderer } = this.#resolveTarget();
    const r = renderer ?? new WebGLRenderer({ canvas, antialias: false, alpha: false });
    r.outputColorSpace = SRGBColorSpace;
    r.toneMapping = ACESFilmicToneMapping;
    r.toneMappingExposure = 1;
    r.shadowMap.enabled = true;
    /* 默认每帧更新；setRender({shadowUpdateHz}) 会改成节流并把 autoUpdate 关掉。
       这里先标一次，保证第一帧就有影子。 */
    r.shadowMap.needsUpdate = true;
    /* r187 移除了 PCFSoftShadowMap（用到会退化成 PCFShadowMap 并告警），直接指定现行类型 */
    r.shadowMap.type = PCFShadowMap;
    /* 关掉自动重置：一帧要渲好几趟（主渲染 + AO + 雾 + 合成 + 辉光…），
       自动重置会让 info 只反映最后一趟。改由管线每帧开头统一 reset，
       这样 stats.drawCalls 才是整帧的真实数量。 */
    r.info.autoReset = false;
    /* 着色器编译失败是**最危险的一类故障**：three 只会往控制台打一行，
       材质随即渲染成黑色，看起来像"灯没开"或"材质没设"。这里把它变成告警，
       调用者能从 warnings / 告警数里看见，不至于对着黑屏查半天。 */
    r.debug.onShaderError = (gl, program) => {
      /* 程序信息日志在有些驱动上是空的（只有 "\0"），真正的语法错误在**每个 shader**
         的 info log 里 —— 两个都拿，否则告警等于没说。 */
      const parts = [gl.getProgramInfoLog(program) ?? ''];
      for (const sh of gl.getAttachedShaders(program) ?? []) parts.push(gl.getShaderInfoLog(sh) ?? '');
      const log = parts.map((t) => t.trim()).filter(Boolean).join('\n').trim();
      this.#warnings.push({
        code: 'SHADER_COMPILE',
        path: 'material',
        message: (log || '着色器编译失败（详见控制台）').slice(0, 1200),
      });
    };
    r.setClearColor(new Color('#000000'), 1);
    this.#renderer = r;

    /* 阴影 CPU 段（M4-4）：包住 shadowMap.render，直写 #shadowWin（stats.segments 合并它）。
       节流跳过的帧（autoUpdate=false 且 needsUpdate=false）不记 —— three 的早退
       发生在包装器里面，从外面先判一次。GPU 侧拆不出来（TIME_ELAPSED 查询不许嵌套），
       阴影的 GPU 时间在 scene 段里。 */
    const shadowMap = r.shadowMap as unknown as {
      render: (lights: { length?: number }, scene: unknown, camera: unknown) => void;
      __h3dShadowTimed?: boolean;
    };
    if (!shadowMap.__h3dShadowTimed) {
      shadowMap.__h3dShadowTimed = true;
      const origRender = shadowMap.render.bind(shadowMap);
      shadowMap.render = (lights, scene, camera) => {
        /* 每帧 renderer.render 会被调用 ~19 次（主场景 + 各全屏 quad pass），每次都进这里；
           quad 场景没有投影灯，three 早退 —— lights 空的调用不计样本，
           否则一帧里 18 个 0 会把唯一的真实值（主场景那次）淹成 p50=0。 */
        if (!lights?.length) return origRender(lights, scene, camera);
        const skipped = !r.shadowMap.autoUpdate && !r.shadowMap.needsUpdate;
        const t0 = performance.now();
        origRender(lights, scene, camera);
        if (!skipped && this.#statsOn) this.#shadowWin.push(performance.now() - t0);
      };
    }
    return r;
  }

  #resolveTarget(): { canvas: HTMLCanvasElement; renderer?: WebGLRenderer } {
    const t = this.#target;
    if (typeof (t as HTMLCanvasElement).getContext === 'function') {
      return { canvas: t as HTMLCanvasElement };
    }
    const o = t as { canvas: HTMLCanvasElement; renderer?: WebGLRenderer };
    return { canvas: o.canvas, renderer: o.renderer };
  }

  /**
   * 把成像参数落到 three 上。`renderer` / `scene` 可能还没建（构造后未 setScene），
   * 那时只记状态，等 setScene 里再落一遍。
   */
  #applyImagingOn(renderer: WebGLRenderer | null, scene: Scene | null): void {
    if (!renderer || !scene) return;
    this.#resolveEnvironment(renderer);
    const bg = this.#resolveBackground();
    scene.environment = this.#envTexture;
    writeImaging(this.#imaging, { renderer, scene }, bg, this.#clearColor);
  }

  /**
   * 环境图（照明用）：预设名或调用者传的等距柱状贴图，过一遍 PMREM 烘成环境贴图。
   *
   * **只在环境图真的换了时才烘**（指纹变了）。这是"一帧十几毫秒、每帧烘必然卡死"
   * 那条边界的唯一防线：随时间变的是**天空**（不烘），环境图是固定的。
   */
  #resolveEnvironment(renderer: WebGLRenderer): void {
    const e = this.#imaging.environment;
    const owned = !isTexture(e);
    const key = owned ? `preset:${e as string}` : `tex:${(e as Texture).uuid}`;
    if (key === this.#envKey && this.#envTexture) return;

    /* 源图可能是调用者的贴图（谁传谁释放），也可能是我们生成的等距柱状图。
       PMREM 会把数据拷走，所以自己生成的那张**烘完立刻释放** —— 只有背景才需要源图，
       而背景已经不跟随环境图了。 */
    const source = owned ? createEnvTexture(e as string) : (e as Texture);
    this.#pmrem ??= new PMREMGenerator(renderer);
    const target = this.#pmrem.fromEquirectangular(source);
    if (owned) source.dispose();
    this.#envTexture?.dispose();
    this.#envTexture = target.texture;
    this.#envKey = key;
  }

  /** 背景解析成一张贴图（纯色返回 null，走 clearColor） */
  #resolveBackground(): Texture | null {
    const bg = this.#imaging.background;
    const kind = backgroundKind(bg);
    if (kind === 'sky') {
      const c = resolveSky(bg as SkySpec);
      const key = `${c.zenith}|${c.horizon}|${c.ground}|${c.band}`;
      if (key !== this.#skyKey || !this.#skyTexture) {
        this.#skyTexture?.dispose();
        this.#skyTexture = createSkyTexture(c);
        this.#skyKey = key;
      }
      return this.#skyTexture;
    }
    /* 不用天空了就把那张图放掉：它是一整张 512×256 的贴图，留着没意义 */
    if (this.#skyTexture) {
      this.#skyTexture.dispose();
      this.#skyTexture = null;
      this.#skyKey = '';
    }
    if (kind === 'texture') return bg as Texture;
    return null;
  }
}

