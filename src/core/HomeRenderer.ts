import type { WebGLRenderer } from 'three';

/**
 * 渲染目标。
 *
 * - `HTMLCanvasElement`：库自建 WebGL 上下文，挂到这块 canvas 上（默认路径）
 * - `{ canvas, renderer }`：注入调用者已有的 three 渲染器，共享 GPU 资源
 *
 * 两者内部走同一个 GLCtx 适配层，其余代码不感知。
 */
export type RenderTarget = HTMLCanvasElement | { canvas: HTMLCanvasElement; renderer: WebGLRenderer };

export interface HomeRendererOptions {
  /** IR 声明的单位。库内部统一米，只在入口换算一次 */
  units?: 'm' | 'mm';
  /** IR 声明的上方向。库内部统一 Y-up，只在入口换算一次 */
  up?: 'y' | 'z';
}

/**
 * 渲染库主体。
 *
 * ⚠ 当前是 M1-1 的骨架：只保存构造参数，不做任何 GPU 工作。
 * 后续按里程碑填充（对应 docs/roadmap.md）：
 *
 *   M1-2  IR 类型与校验（units / up 归一化）
 *   M1-4  IR → 几何、合批、材质映射
 *   M1-6  管线：composer、AO、雾、辉光、调色、MSAA、阴影
 *   M2    材质四层与 describe()
 *   M3    实例化、patch、setTransforms、交互提示
 *   M4    画质参数集、光照与 IBL
 *   M5    生命周期、context lost、warmup
 */
export class HomeRenderer {
  readonly #target: RenderTarget;
  readonly #options: Required<HomeRendererOptions>;
  #disposed = false;

  constructor(target: RenderTarget, options: HomeRendererOptions = {}) {
    if (target == null) {
      throw new TypeError('HomeRenderer: 需要一个 canvas 或 { canvas, renderer }');
    }
    this.#target = target;
    this.#options = {
      units: options.units ?? 'm',
      up: options.up ?? 'y',
    };
  }

  /** 构造参数的只读快照（调试用；业务状态不在这里） */
  get options(): Readonly<Required<HomeRendererOptions>> {
    return this.#options;
  }

  /** 是否已释放 */
  get disposed(): boolean {
    return this.#disposed;
  }

  /** 释放所有 GPU 资源。调用后本实例不可再用 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    void this.#target;
  }
}
