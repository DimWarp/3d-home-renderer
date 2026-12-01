import {
  ACESFilmicToneMapping, Box3, Color, DirectionalLight, Group, InstancedMesh, Matrix4, Mesh,
  PCFShadowMap, PMREMGenerator, SRGBColorSpace, Scene, SpotLight, Vector3, VSMShadowMap,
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
import { createEnvTexture } from '../env/preset.js';
import { applyEnv, writeEnv, type EnvPatch, type EnvState } from '../env/runtime.js';
import { createPipeline, DEFAULT_PIPELINE, type Pipeline, type PipelineParams } from '../pipeline/createPipeline.js';
import { RollWindow, type StatsOptions, type TimingSnapshot } from '../pipeline/timing.js';
import {
  DEFAULT_QUALITY, splitQuality, type QualityInput, type QualityParams,
} from './quality.js';
import { describeRenderer, type DescribeResult } from '../query/describe.js';

/** 渲染目标：自建上下文，或注入调用者已有的 three 渲染器 */
export type RenderTarget = HTMLCanvasElement | { canvas: HTMLCanvasElement; renderer: WebGLRenderer };

export interface HomeRendererOptions {
  /** IR 声明的单位。库内部统一米，只在入口换算一次 */
  units?: 'm' | 'mm' | 'cm';
  /** IR 声明的上方向。库内部统一 Y-up，只在入口换算一次 */
  up?: 'y' | 'z';
  /** 管线参数覆盖，缺的沿用 DEFAULT_PIPELINE */
  pipeline?: Partial<PipelineParams>;
  /** 画质参数覆盖（像素比上限、阴影预算），缺的沿用 DEFAULT_QUALITY */
  quality?: Partial<QualityParams>;
}

let ltcReady = false;

/** 投影只可能来自这两类灯（点光的 cube map 太贵，库不支持）；也给 TS 一个窄化依据 */
const isShadowLight = (o: Object3D): o is DirectionalLight | SpotLight =>
  (o as DirectionalLight).isDirectionalLight === true || (o as SpotLight).isSpotLight === true;

const isDrawableMesh = (o: Object3D): o is Mesh | InstancedMesh =>
  (o as Mesh).isMesh === true || (o as InstancedMesh).isInstancedMesh === true;

/** 只有这些变化会改变 pass 拓扑或缓冲尺寸，必须重建 composer */
const topologyKey = (p: PipelineParams): string => [
  p.bloomOn, p.fogOn, p.aoStrength > 0, p.aoScale, p.fogScale, p.bloomScale, p.msaa,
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
  #envPreset = '';
  #envTexture: Texture | null = null;
  /** 画面底子的当前值（IBL 强度 / 曝光 / 旋转 / 底色）。`setEnv` 只改它 */
  #env: EnvState = { intensity: 1, exposure: 1, rotation: 0, background: '#000000' };
  /** 底色复用同一个 Color：setEnv 可能每帧调，不该每帧 new */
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
    this.#options = { units: options.units ?? 'm', up: options.up ?? 'y' };
    this.#pipelineParams = { ...DEFAULT_PIPELINE, ...(options.pipeline ?? {}) };
    const q = splitQuality(options.quality ?? {});
    this.#quality = { ...DEFAULT_QUALITY, ...q.quality };
    /* 构造时给的是"初始档位"，不产生告警噪声；非法值已在 splitQuality 里被 clamp */
    this.#pipelineParams = { ...this.#pipelineParams, ...q.pipeline };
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
    return describeRenderer(this.#pipelineParams, this.#quality, animations);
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
    this.#applyEnvironment(renderer, scene, normalized);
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
   * **不能改的**：灯的数量、`type`、`shadow` —— three 把它们编译进 shader 的
   * `NUM_*_LIGHTS` / `NUM_*_SHADOWS`。要换类型只能重新 `setScene`。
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
   * 画面底子：IBL 强度 / 曝光 / 环境旋转 / 底色。**只写 uniform 级的值**，
   * 不重建场景、不重建管线、不重编译材质 —— 可以每帧跟着滑杆调。
   *
   * 典型用法是"一天里的时间"：太阳的方向/颜色/强度走 `setLights`，
   * 同一次操作里用它把环境压暗、把窗光调暖，两边必须一起动，
   * 否则会出现"太阳落山了，屋里还是白天"的假夜景。
   *
   * 换 IBL preset **不在这里**：要重新生成等距柱状图并过一遍 PMREM，
   * 属于 `setScene` 的范畴，写了只会得到 `ENV_PRESET_NEEDS_SCENE` 告警。
   */
  setEnv(patch: EnvPatch): readonly Warning[] {
    this.#assertAlive();
    const warnings = applyEnv(this.#env, patch, (w) => this.#warnings.push(w));
    /* 还没 setScene 时只记状态：等场景建好，`#applyEnvironment` 会把它落进去 */
    if (this.#renderer && this.#scene) writeEnv(this.#env, {
      scene: this.#scene,
      renderer: this.#renderer,
    }, this.#clearColor);
    return warnings;
  }

  /** 当前画面底子（只读快照）。"现在环境到底是什么样"以它为准，不要从 three 对象反查 */
  get env(): Readonly<EnvState> {
    return { ...this.#env };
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
   * 矩阵用 IR 坐标（米 / Y-up），列主序；库内部会乘回资产的 units/up 修正。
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
    slot: number; type: string; visible: boolean; castShadow: boolean; intensity: number;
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

  /** 当前管线参数（只读快照，改它不生效） */
  get pipeline(): Readonly<PipelineParams> {
    return this.#pipelineParams;
  }

  /**
   * 改管线参数。只做合并，没传的沿用当前值。
   *
   * 只改 uniform 级的（光圈、弥散、对焦、AO/辉光强度、调色开关）时是即时的，
   * 不重建 buffer。改 pass 拓扑（开关 AO/雾/辉光、改缓冲比例）才重建 composer。
   * 典型用法：
   *   `setPipeline({ dofOn: false })` 看材质细节
   *   `setPipeline({ dofFocus: camera.position.distanceTo(controls.target) })` 跟焦
   */
  setPipeline(patch: Partial<PipelineParams>): void {
    this.#assertAlive();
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

  /** 当前画质档位（只读快照） */
  get quality(): Readonly<QualityParams> {
    return this.#quality;
  }

  /**
   * 改画质参数。**能力化参数集，不是 `'high' | 'low'`**：不同设备的瓶颈不一样
   * （有的怕填充率、有的怕顶点、有的怕后期 pass），枚举档位总有一头不合适。
   *
   * 两类键混在一起收：
   * - 管线键（`aoScale` / `aoStrength` / `fogScale` / `bloom` / `msaa` …）转交 `setPipeline`，
   *   uniform 级即时生效，开关与缓冲尺寸才会重建 composer；
   * - 画质键（`dprCap` / `shadow*`）不碰 composer，改的是渲染器像素比与投影预算 ——
   *   代价是"下一次阴影更新"，不是"重建整条 pass 链"。
   *
   * 所有值都 clamp 到合法范围并**如实告警**（`QUALITY_CLAMPED` / `QUALITY_BAD_VALUE`），
   * 不静默吞掉调用者写错的数。
   */
  setQuality(patch: QualityInput): readonly Warning[] {
    this.#assertAlive();
    const { pipeline, quality, warnings } = splitQuality(patch);
    this.#warnings.push(...warnings);
    if (Object.keys(pipeline).length) this.setPipeline(pipeline);
    if (Object.keys(quality).length) {
      this.#quality = { ...this.#quality, ...quality };
      this.#applyQuality();
    }
    return warnings;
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
          density: 0, shaftGain: 0, uniform: 0.45, haze: '#20242e', box: null, aperture: null,
        },
        boxMin: this.#boxMin,
        boxMax: this.#boxMax,
        sun: this.#built?.sun ?? null,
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

    this.#updateShadowDistance(camera);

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
      const wantType = q.shadowSoftness >= 0.5 ? VSMShadowMap : PCFShadowMap;
      if (renderer.shadowMap.type !== wantType) {
        renderer.shadowMap.type = wantType;
        renderer.shadowMap.needsUpdate = true;
      }
      const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
      const want = q.dprCap > 0 ? Math.min(dpr, q.dprCap) : dpr;
      if (Math.abs(renderer.getPixelRatio() - want) > 1e-6) {
        /* setPixelRatio 只改内部比例，不动 canvas.width —— 所以下一帧 render 的
           "像素尺寸对不上"判断会成立，自动走一次 setSize（不用在这里手动置 0）。 */
        renderer.setPixelRatio(want);
      }
    }

    const root = this.#built?.root;
    if (!root) return;

    /* ── 灯：预算 + 贴图尺寸 ── */
    let budget = q.shadowLights;
    root.traverse((o) => {
      if (!isShadowLight(o)) return;
      const l = o;
      if (l.userData.h3dShadowWanted !== true) {
        /* IR 没让它投影：无论预算多少都不该开 */
        l.castShadow = false;
        return;
      }
      const on = budget > 0;
      if (on) budget--;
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
      /* VSM 的半影宽度：radius（像素）越大越软。blurSamples 固定 8 足够平滑，
         three 的 VSM 用两遍可分离高斯，samples 超过 8 收益极小。 */
      if (q.shadowSoftness >= 0.5) {
        l.shadow.radius = q.shadowRadius;
        l.shadow.blurSamples = 8;
      }
    });

    /* ── 物件：高度门槛（距离门槛在 render 里按相机算） ── */
    root.traverse((o) => {
      if (!isDrawableMesh(o)) return;
      const mesh = o;
      const wants = mesh.userData.h3dCastShadow === true;
      const veto = mesh.userData.h3dMatNoShadow === true;
      const h = typeof mesh.userData.h3dHeight === 'number' ? mesh.userData.h3dHeight : 0;
      const on = wants && !veto && h >= q.castShadowMinHeight;
      if (mesh.castShadow !== on) mesh.castShadow = on;
    });

    if (renderer) renderer.shadowMap.needsUpdate = true;
  }

  /**
   * 按相机距离决定"这件还配不配投影"。每帧一次，O(物件数)，一次矩阵平移读取，
   * 比"为了省顶点而全场景重算"便宜得多。
   */
  #updateShadowDistance(camera: Camera): void {
    const limit = this.#quality.shadowDistance;
    if (limit <= 0 || !this.#built) return;
    const cam = camera as unknown as { matrixWorld: Matrix4 };
    const e = cam.matrixWorld.elements;
    const cx = e[12]!, cy = e[13]!, cz = e[14]!;
    const minH = this.#quality.castShadowMinHeight;
    let changed = false;

    this.#built.root.traverse((o) => {
      if (!isDrawableMesh(o)) return;
      const mesh = o;
      if (mesh.userData.h3dCastShadow !== true) return;
      /* 材质否决（玻璃）与距离无关：一旦否决就永不投 */
      if (mesh.userData.h3dMatNoShadow === true) return;
      const h = typeof mesh.userData.h3dHeight === 'number' ? mesh.userData.h3dHeight : 0;
      const m = mesh.matrixWorld.elements;
      const dist = Math.hypot(m[12]! - cx, m[13]! - cy, m[14]! - cz);
      const on = h >= minH && dist <= limit;
      if (mesh.castShadow !== on) {
        mesh.castShadow = on;
        changed = true;
      }
    });

    if (changed && this.#renderer) this.#renderer.shadowMap.needsUpdate = true;
  }

  #ensureRenderer(): WebGLRenderer {
    if (this.#renderer) return this.#renderer;

    const { canvas, renderer } = this.#resolveTarget();
    const r = renderer ?? new WebGLRenderer({ canvas, antialias: false, alpha: false });
    r.outputColorSpace = SRGBColorSpace;
    r.toneMapping = ACESFilmicToneMapping;
    r.toneMappingExposure = 1;
    r.shadowMap.enabled = true;
    /* 默认每帧更新；setQuality({shadowUpdateHz}) 会改成节流并把 autoUpdate 关掉。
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

  #applyEnvironment(renderer: WebGLRenderer, scene: Scene, ir: NormalizedIR): void {
    /* IR 给的是"这个场景的底子"，记进状态后由 writeEnv 统一落地；
       之后 setEnv 改的就是同一份状态，不会出现"setScene 一半、setEnv 一半"的分裂。 */
    this.#env = {
      intensity: ir.env.intensity,
      exposure: ir.env.exposure,
      rotation: ir.env.rotation,
      background: ir.env.background,
    };
    /* 底色要经过色调映射与调色，所以"看起来和 CSS 里那个颜色一样"是做不到的：
       给 #000000 经 ACES + 抬阴影之后输出约 #0e0e0f，正好是深色片的观感。 */

    if (ir.env.preset !== this.#envPreset || !this.#envTexture) {
      this.#pmrem ??= new PMREMGenerator(renderer);
      const source = createEnvTexture(ir.env.preset);
      const target = this.#pmrem.fromEquirectangular(source);
      source.dispose();

      this.#envTexture?.dispose();
      this.#envTexture = target.texture;
      this.#envPreset = ir.env.preset;
    }

    scene.environment = this.#envTexture;
    writeEnv(this.#env, { scene, renderer }, this.#clearColor);
  }
}
