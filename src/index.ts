/**
 * 3D Home Renderer —— 家装实时渲染库
 *
 * 契约：本模块只导出类和纯类型，import 时不得创建任何资源、读取 DOM、写全局。
 * 唯一入口 `new HomeRenderer(target, opts)`，唯一出口 `dispose()`。
 */
export { HomeRenderer } from './core/HomeRenderer.js';
export type { HomeRendererOptions, RenderTarget } from './core/HomeRenderer.js';
export type {
  PipelineParams,
} from './pipeline/createPipeline.js';
export type { QualityParams, QualityInput } from './core/quality.js';
export { DEFAULT_QUALITY, QUALITY_RANGES, splitQuality } from './core/quality.js';
export type { StatsOptions, TimingSnapshot, WindowStats } from './pipeline/timing.js';
export type { TransformPatch } from './build/buildScene.js';
export type { PatchOp, MaterialParamsPatch, OverrideParams } from './build/patch.js';
export type { LightsPatch, LightSlotPatch } from './build/lights.js';
export type { EnvPatch, EnvState } from './env/runtime.js';
export type {
  DescribeResult, ParamSchema, ParamScope, ParamAffects, ParamType,
} from './query/describe.js';

/* IR 类型：调用者拼数据时需要，纯类型，运行时零开销 */
export type {
  IR, IRAsset, IRItem, IRMaterial, IRTexture, IROverlay, IRLight, IRLights, IREnv,
  IRAtmosphere, IRFog, IRFogAperture, IRSurface, IRPattern,
  LengthUnit, UpAxis, LightType, SurfaceBase,
} from './ir/types.js';
