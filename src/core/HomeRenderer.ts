import {
  ACESFilmicToneMapping, Color, Matrix4, PCFSoftShadowMap, PMREMGenerator,
  RectAreaLight, SRGBColorSpace, Scene, WebGLRenderer,
  type Camera, type Object3D, type Texture,
} from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { normalizeIR, type NormalizedIR, type Warning } from '../ir/normalize.js';
import type { IR } from '../ir/types.js';
import { buildScene, fitShadowToScene, type BuiltScene } from '../build/buildScene.js';
import { createEnvTexture } from '../env/preset.js';
import { createPipeline, type Pipeline } from '../pipeline/createPipeline.js';

/** 渲染目标：自建上下文，或注入调用者已有的 three 渲染器 */
export type RenderTarget = HTMLCanvasElement | { canvas: HTMLCanvasElement; renderer: WebGLRenderer };

export interface HomeRendererOptions {
  /** IR 声明的单位。库内部统一米，只在入口换算一次 */
  units?: 'm' | 'mm' | 'cm';
  /** IR 声明的上方向。库内部统一 Y-up，只在入口换算一次 */
  up?: 'y' | 'z';
}

let ltcReady = false;

/**
 * 渲染库主体。
 *
 * 当前进度：M1-4 —— 几何 + 材质 + 灯光 + IBL，直出画面。
 * 管线（AO / 雾 / 辉光 / 调色 / MSAA）在 M1-6，届时 render() 内部换成 composer。
 */
export class HomeRenderer {
  readonly #target: RenderTarget;
  readonly #options: Required<HomeRendererOptions>;

  #renderer: WebGLRenderer | null = null;
  #scene: Scene | null = null;
  #built: BuiltScene | null = null;
  #camera: Camera | null = null;

  #pipeline: Pipeline | null = null;
  #pipelineKey = '';

  #pmrem: PMREMGenerator | null = null;
  #envPreset = '';
  #envTexture: Texture | null = null;

  #warnings: Warning[] = [];
  #disposed = false;

  constructor(target: RenderTarget, options: HomeRendererOptions = {}) {
    if (target == null) {
      throw new TypeError('HomeRenderer: 需要一个 canvas 或 { canvas, renderer }');
    }
    this.#target = target;
    this.#options = { units: options.units ?? 'm', up: options.up ?? 'y' };
  }

  get options(): Readonly<Required<HomeRendererOptions>> {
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
    meshes: number; materials: number; lights: number; triangles: number; drawCalls: number;
  } {
    return {
      meshes: this.#built?.counts.meshes ?? 0,
      materials: this.#built?.counts.materials ?? 0,
      lights: this.#built?.counts.lights ?? 0,
      triangles: this.#built?.counts.triangles ?? 0,
      drawCalls: this.#renderer?.info.render.calls ?? 0,
    };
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

    this.#applyAreaLights(scene);
    this.#applyEnvironment(renderer, scene, normalized);
    fitShadowToScene(built.root);

    this.#built?.dispose();
    this.#scene?.clear();
    this.#built = built;
    this.#scene = scene;
    return warnings;
  }

  /** 相机归调用者，库只负责用 */
  setCamera(camera: Camera): void {
    this.#assertAlive();
    this.#camera = camera;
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
      this.#pipeline = createPipeline(renderer, scene, camera);
      this.#pipelineKey = key;
    } else if (resized) {
      this.#pipeline.setSize(w, h);
    }

    this.#pipeline.composer.render(dt);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#pipeline?.dispose();
    this.#pipeline = null;
    this.#built?.dispose();
    this.#scene?.clear();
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
    r.shadowMap.type = PCFSoftShadowMap;
    r.setClearColor(new Color('#0a0c11'), 1);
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
