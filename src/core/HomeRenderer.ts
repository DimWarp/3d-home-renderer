import {
  ACESFilmicToneMapping, Box3, Color, Group, Matrix4, PCFShadowMap, PMREMGenerator,
  RectAreaLight, SRGBColorSpace, Scene, Vector3, WebGLRenderer,
  type Camera, type Object3D, type Texture,
} from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { normalizeIR, type NormalizedIR, type Warning } from '../ir/normalize.js';
import type { IR } from '../ir/types.js';
import {
  applyTransforms, buildScene, fitShadowToScene, type BuiltScene, type TransformPatch,
} from '../build/buildScene.js';
import { applyOverrides, applyPatch, type OverrideParams, type PatchOp } from '../build/patch.js';
import { createEnvTexture } from '../env/preset.js';
import { createPipeline, DEFAULT_PIPELINE, type Pipeline, type PipelineParams } from '../pipeline/createPipeline.js';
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
}

let ltcReady = false;

/** 只有这些变化会改变 pass 拓扑或缓冲尺寸，必须重建 composer */
const topologyKey = (p: PipelineParams): string => [
  p.bloomOn, p.fogOn, p.aoStrength > 0, p.aoScale, p.fogScale, p.bloomScale,
].join('|');

/**
 * 渲染库主体。
 *
 * 当前进度：M1-6 —— 几何 + 材质 + 灯光 + IBL + 管线（AO / 雾与光轴 / 景深 /
 * 辉光 / 调色），render() 内部走 composer。
 */
export class HomeRenderer {
  readonly #target: RenderTarget;
  readonly #options: Required<Omit<HomeRendererOptions, 'pipeline'>>;

  #renderer: WebGLRenderer | null = null;
  #scene: Scene | null = null;
  #built: BuiltScene | null = null;
  /* 调用者的叠加层：常驻，换场景时跟着挪过去 */
  readonly #overlay = new Group();
  #camera: Camera | null = null;

  #pipeline: Pipeline | null = null;
  #pipelineKey = '';
  #pipelineTopology = '';
  #pipelineParams: PipelineParams = { ...DEFAULT_PIPELINE };

  #normalized: NormalizedIR | null = null;
  #boxMin = new Vector3();
  #boxMax = new Vector3();

  #pmrem: PMREMGenerator | null = null;
  #envPreset = '';
  #envTexture: Texture | null = null;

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
  }

  get options(): Readonly<Required<Omit<HomeRendererOptions, 'pipeline'>>> {
    return this.#options;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /** 上一次 setScene 产生的告警（只读快照） */
  get warnings(): readonly Warning[] {
    return this.#warnings;
  }

  /** 只读统计，供调用者决定要不要降档 */
  get stats(): {
    items: number; meshes: number; materials: number; lights: number; triangles: number;
    textures: number; instances: number; groups: number;
    drawCalls: number; rebuilds: number;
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
      drawCalls: this.#pipeline?.frame.calls ?? 0,
      rebuilds: this.#rebuilds,
    };
  }

  /**
   * 能力清单。调用者据此生成 UI，不要两边各写一份滑杆表。
   *
   * `affects:'uniform'` 的项改完立刻生效且不重建 composer；
   * `regroup` 会重建整条 pass 链，UI 应该在松手后再提交。
   */
  describe(): DescribeResult {
    return describeRenderer(this.#pipelineParams);
  }

  /** 全量快照：替换一切，旧 id 立刻失效 */
  setScene(ir: IR): readonly Warning[] {
    this.#assertAlive();
    const { ir: normalized, warnings } = normalizeIR(ir);
    this.#warnings = warnings;

    const renderer = this.#ensureRenderer();
    const scene = new Scene();
    scene.name = 'home-renderer';

    const built = buildScene(normalized);
    scene.add(built.root);
    /* overlay 是常驻对象：add 到新场景会把它从旧场景摘下来。
       放在 built.root 之后、旧场景 clear 之前，clear 就碰不到它。 */
    this.#overlay.name = 'h3d-overlay';
    scene.add(this.#overlay);

    this.#applyAreaLights(scene);
    this.#applyEnvironment(renderer, scene, normalized);
    fitShadowToScene(built.root);

    // 场景包围盒：体积雾的体积盒缺省就用它
    built.root.updateMatrixWorld(true);
    const box = new Box3().setFromObject(built.root);
    if (box.isEmpty()) {
      this.#boxMin.set(-1, -1, -1);
      this.#boxMax.set(1, 1, 1);
    } else {
      this.#boxMin.copy(box.min);
      this.#boxMax.copy(box.max);
    }

    this.#built?.dispose();
    this.#scene?.clear();
    this.#built = built;
    this.#scene = scene;
    this.#normalized = normalized;
    this.#rebuilds++;
    this.#pipeline = null;          // 场景换了，旧管线连的树已经不在
    this.#pipelineKey = '';
    return warnings;
  }

  /** 相机归调用者，库只负责用 */
  setCamera(camera: Camera): void {
    this.#assertAlive();
    this.#camera = camera;
  }

  /**
   * 叠加层：库把它挂在渲染场景里，调用者往里放自己的 three 对象
   * （选中线框、光标指示、测量标尺……）。
   *
   * 为什么需要它：场景是库私有的，调用者没有别的办法把东西塞进渲染树；
   * 而"选中框"这类东西必须和场景一起过相机、过遮挡，用 DOM 只能画平面框。
   *
   * 契约：
   * - 库只负责**挂载与渲染**，不读、不改、不 dispose 里面的对象。谁放谁清。
   * - `setScene` 换场景时这个组会整体挪到新场景，内容保留 —— 旧 id 可能已经
   *   失效，调用者要在 setScene 之后自己清掉过时的东西。
   * - 不参与包围盒统计与阴影相机拟合，不进 `stats.meshes`。
   * - 渲染时仍会记进 `stats.drawCalls`（renderer.info 是全局计数），所以
   *   验收里的 draw call 预算要把它算进去。
   * - 想让它永远压在其他物体上面，自己给材质设 `depthTest:false` 和
   *   `renderOrder`；库不替调用者决定层级。
   */
  get overlay(): Group {
    this.#assertAlive();
    return this.#overlay;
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

  /** 由调用者的 raf 驱动。dt 单位秒（M1 暂未消费，留给内部微动） */
  render(dt = 0): void {
    if (this.#disposed) return;
    const renderer = this.#renderer;
    const scene = this.#scene;
    const camera = this.#camera;
    if (!renderer || !scene || !camera) return;

    const canvas = renderer.domElement;
    const w = canvas.clientWidth || canvas.width;
    const h = canvas.clientHeight || canvas.height;
    const resized = w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h);
    if (resized) renderer.setSize(w, h, false);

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
      this.#pipelineKey = key;
      this.#pipelineTopology = topologyKey(this.#pipelineParams);
    } else if (resized) {
      this.#pipeline.setSize(w, h);
    }

    // 内部时间交给管线累加（雾的漂移用它）：render(0) 表示"画一帧但不推进"，
    // 用于出图与冻结测试。上限 0.1s，防止切标签页回来时雾跳一下。
    this.#pipeline.render(Math.min(Math.max(dt, 0), 0.1));
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#pipeline?.dispose();
    this.#pipeline = null;
    this.#built?.dispose();
    this.#scene?.clear();
    this.#normalized = null;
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

  #ensureRenderer(): WebGLRenderer {
    if (this.#renderer) return this.#renderer;

    const { canvas, renderer } = this.#resolveTarget();
    const r = renderer ?? new WebGLRenderer({ canvas, antialias: false, alpha: false });
    r.outputColorSpace = SRGBColorSpace;
    r.toneMapping = ACESFilmicToneMapping;
    r.toneMappingExposure = 1;
    r.shadowMap.enabled = true;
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
      const log = (gl.getProgramInfoLog(program) ?? '').trim();
      this.#warnings.push({
        code: 'SHADER_COMPILE',
        path: 'material',
        message: (log || '着色器编译失败（详见控制台）').slice(0, 400),
      });
    };
    r.setClearColor(new Color('#000000'), 1);
    this.#renderer = r;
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

  #applyAreaLights(scene: Scene): void {
    type PendingArea = { color: string | number; intensity: number; matrix: number[] | null; size: [number, number] | null };
    const pending: PendingArea[] = [];
    const placeholders: Object3D[] = [];

    // 先收集再改树：在 traverse 里 remove 会让索引错位（three 会拿到 undefined 子节点）
    scene.traverse(o => {
      const data = (o.userData as { area?: PendingArea }).area;
      if (data) { pending.push(data); placeholders.push(o); }
    });
    if (!pending.length) return;

    if (!ltcReady) {
      RectAreaLightUniformsLib.init();
      ltcReady = true;
    }
    for (const ph of pending) {
      const [w, h] = ph.size ?? [1, 1];
      const light = new RectAreaLight(new Color(ph.color), ph.intensity, w, h);
      light.name = 'area-light';
      if (ph.matrix) {
        const m = new Matrix4().fromArray(ph.matrix);
        light.position.setFromMatrixPosition(m);
        light.quaternion.setFromRotationMatrix(m);
      }
      scene.add(light);
    }
    // 占位对象用完即弃
    for (const o of placeholders) o.removeFromParent();
  }

  #applyEnvironment(renderer: WebGLRenderer, scene: Scene, ir: NormalizedIR): void {
    renderer.toneMappingExposure = ir.env.exposure;
    /* 底色要经过色调映射与调色，所以"看起来和 CSS 里那个颜色一样"是做不到的：
       给 #000000 经 ACES + 抬阴影之后输出约 #0e0e0f，正好是深色片的观感。 */
    renderer.setClearColor(new Color(ir.env.background), 1);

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
    scene.environmentIntensity = ir.env.intensity;
    scene.environmentRotation.set(0, ir.env.rotation, 0);
  }
}
