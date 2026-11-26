/**
 * 后处理管线：主渲染 → 辉光 → 调色 → 输出。
 *
 * 顺序照参考场景：辉光与调色都在**色调映射之前**（线性空间），
 * 最后由 OutputPass 做色调映射与 sRGB 编码。
 *
 * AO 与体积雾是参考场景里自己写的 ScaledPass + 合成趟，体量大、依赖深度与法线，
 * 放在下一步单独接（届时插在 RenderPass 之后、辉光之前）。
 */
import {
  DepthTexture, NearestFilter, UnsignedIntType, Vector2,
  type Camera, type Scene, type WebGLRenderer,
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GradeShader } from './gradeShader.js';

export interface PipelineParams {
  /** 辉光强度 / 半径 / 阈值 */
  bloom: [number, number, number];
  /** 辉光缓冲的分辨率比例（参考场景用 0.5） */
  bloomScale: number;
}

export const DEFAULT_PIPELINE: PipelineParams = {
  bloom: [0.26, 0.16, 0.8],
  bloomScale: 0.5,
};

export interface Pipeline {
  composer: EffectComposer;
  setSize(width: number, height: number): void;
  dispose(): void;
}

function attachDepth(rt: { depthTexture: DepthTexture | null }, w: number, h: number): void {
  const dt = new DepthTexture(w, h, UnsignedIntType);
  dt.minFilter = NearestFilter;
  dt.magFilter = NearestFilter;
  rt.depthTexture = dt;
}

export function createPipeline(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  params: PipelineParams = DEFAULT_PIPELINE,
): Pipeline {
  const composer = new EffectComposer(renderer);
  const size = renderer.getDrawingBufferSize(new Vector2());

  // 两个主缓冲都挂深度：AO / 雾 / 景深都要读深度，场景渲染时顺带填好
  attachDepth(composer.renderTarget1, size.x, size.y);
  attachDepth(composer.renderTarget2, size.x, size.y);

  composer.addPass(new RenderPass(scene, camera));

  const [strength, radius, threshold] = params.bloom;
  const bloom = new UnrealBloomPass(new Vector2(1, 1), strength, radius, threshold);
  // 参考场景把辉光链整体降到半分辨率：模糊本来就要糊，省一半填充
  const bloomSetSize = UnrealBloomPass.prototype.setSize;
  bloom.setSize = function (w: number, h: number) {
    bloomSetSize.call(this, Math.max(1, Math.round(w * params.bloomScale)), Math.max(1, Math.round(h * params.bloomScale)));
  };
  composer.addPass(bloom);

  const grade = new ShaderPass(GradeShader);
  composer.addPass(grade);

  composer.addPass(new OutputPass());

  composer.setSize(size.x, size.y);

  return {
    composer,
    setSize(width, height) {
      composer.setSize(width, height);
      const s = renderer.getDrawingBufferSize(new Vector2());
      if (composer.renderTarget1.depthTexture) {
        composer.renderTarget1.depthTexture.image.width = s.x;
        composer.renderTarget1.depthTexture.image.height = s.y;
        composer.renderTarget1.depthTexture.needsUpdate = true;
      }
      if (composer.renderTarget2.depthTexture) {
        composer.renderTarget2.depthTexture.image.width = s.x;
        composer.renderTarget2.depthTexture.image.height = s.y;
        composer.renderTarget2.depthTexture.needsUpdate = true;
      }
    },
    dispose() {
      composer.dispose();
    },
  };
}
