/**
 * 两个自定义 pass。都是参考场景里已有的东西，搬过来时只做了一件事：
 * 把对全局 `camera` 的依赖改成构造参数。
 */
import {
  HalfFloatType, MathUtils, NoBlending, ShaderMaterial, UniformsUtils,
  WebGLRenderTarget, type Camera, type WebGLRenderer,
} from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

type Uniform = { value: unknown };
export type UniformSet = Record<string, Uniform>;

interface ShaderLike<U extends UniformSet> {
  uniforms: U;
  vertexShader: string;
  fragmentShader: string;
}

/**
 * 缩放 pass：渲进自己的低分辨率缓冲，不碰主缓冲（`needsSwap = false`）。
 *
 * 顺带把两个跟相机/分辨率有关的量算好：
 * - `uProjScale` = 0.5 * h / tan(fov/2)，用于"世界半径 → 屏幕像素"
 * - `uRes` = 自己缓冲的像素尺寸
 */
export class ScaledPass<U extends UniformSet = UniformSet> extends Pass {
  readonly uniforms: U;
  readonly rt: WebGLRenderTarget;
  #material: ShaderMaterial;
  #quad: FullScreenQuad;
  #camera: Camera;

  constructor(shader: ShaderLike<U>, readonly scale: number, camera: Camera) {
    super();
    this.#camera = camera;
    this.needsSwap = false;
    // 克隆一份：uniform 对象是模块级单例，两个 HomeRenderer 会互相踩
    this.uniforms = UniformsUtils.clone(shader.uniforms) as U;
    this.#material = new ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: shader.vertexShader,
      fragmentShader: shader.fragmentShader,
      depthTest: false,
      depthWrite: false,
      blending: NoBlending,
    });
    this.#quad = new FullScreenQuad(this.#material);
    this.rt = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
  }

  override setSize(w: number, h: number): void {
    this.rt.setSize(Math.max(1, Math.round(w * this.scale)), Math.max(1, Math.round(h * this.scale)));
  }

  override render(renderer: WebGLRenderer, _write: WebGLRenderTarget, read: WebGLRenderTarget): void {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.rt);

    const u = this.uniforms as UniformSet;
    u.uRes && ((u.uRes.value as { set(x: number, y: number): void }).set(this.rt.width, this.rt.height));
    if (u.uProjScale) {
      const cam = this.#camera as unknown as { fov?: number };
      const fov = cam.fov ?? 50;
      u.uProjScale.value = 0.5 * this.rt.height / Math.tan(MathUtils.degToRad(fov) * 0.5);
    }
    if (u.tDiffuse) u.tDiffuse.value = read.texture;
    if (u.uDepth) u.uDepth.value = read.depthTexture;

    this.#quad.render(renderer);
    renderer.setRenderTarget(prev);
  }

  override dispose(): void {
    this.rt.dispose();
    this.#material.dispose();
    this.#quad.dispose();
  }
}

/**
 * 合成趟要多做一件事：把深度绑成"这一帧场景实际渲进去的那张缓冲"的深度。
 *
 * composer 的两张缓冲是乒乓的，RenderPass 永远渲进当前的 readBuffer，所以深度
 * 必须跟着 readBuffer 走；写死成 renderTarget1 的话，隔一帧就拿上一帧的深度去做
 * AO/景深（相机一动就对不上）。
 */
export class DepthAwarePass extends ShaderPass {
  override render(
    renderer: WebGLRenderer,
    writeBuffer: WebGLRenderTarget,
    readBuffer: WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    if (this.uniforms.uDepth) this.uniforms.uDepth.value = readBuffer.depthTexture;
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }
}
