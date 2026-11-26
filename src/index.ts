/**
 * 3D Home Renderer —— 家装实时渲染库
 *
 * 契约：本模块**只导出类**，import 时不得创建任何资源、读取 DOM、写全局。
 * 唯一入口 `new HomeRenderer(target, opts)`，唯一出口 `dispose()`。
 */
export { HomeRenderer } from './core/HomeRenderer.js';
export type { HomeRendererOptions, RenderTarget } from './core/HomeRenderer.js';
export type { PipelineParams } from './pipeline/createPipeline.js';

/* IR 类型：调用者拼数据时需要，纯类型，运行时零开销 */
export type {
  IR, IRAsset, IRItem, IRMaterial, IRTexture, IROverlay, IRLight, IRLights, IREnv,
  IRAtmosphere, IRFog, IRFogAperture, IRSurface, IRPattern,
  LengthUnit, UpAxis, LightType, SurfaceBase,
} from './ir/types.js';
