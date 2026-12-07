/**
 * 3D Home Renderer —— 家装实时渲染库
 *
 * 契约：本模块只导出类和纯类型，import 时不得创建任何资源、读取 DOM、写全局。
 * 唯一入口 `new HomeRenderer(target, opts)`，唯一出口 `dispose()`。
 *
 * 渲染参数只有一个入口 `setRender(patch)`，参数名与 `describe().params[].key` 一致。
 * 设计记录见 docs/render-params.md。
 */
export { HomeRenderer } from './core/HomeRenderer.js';
export type {
  HomeRendererOptions, RenderTarget, RenderPatch, RenderState,
} from './core/HomeRenderer.js';
export type {
  PipelineParams,
} from './pipeline/createPipeline.js';
export type { QualityParams, QualityInput } from './core/quality.js';
export { DEFAULT_QUALITY, QUALITY_RANGES, splitQuality } from './core/quality.js';
export type {
  ImagingParams, ImagingPatch, BackgroundSpec, SkySpec, BackgroundKind,
  ToneMappingMode, RenderPreset,
} from './core/imaging.js';
export {
  DEFAULT_IMAGING, IMAGING_RANGES, RENDER_PRESETS, TONE_MAPPINGS, TONE_MAPPING_MODES,
  BACKGROUND_KINDS, backgroundKind, resolveSky,
} from './core/imaging.js';
export { ENV_PRESETS, createEnvTexture, createSkyTexture } from './env/preset.js';
export type { SkyColors, EnvPreset } from './env/preset.js';
export type { StatsOptions, TimingSnapshot, WindowStats } from './pipeline/timing.js';
export type { TransformPatch } from './build/buildScene.js';
export type { PatchOp, MaterialParamsPatch, OverrideParams } from './build/patch.js';
export type { LightsPatch, LightSlotPatch } from './build/lights.js';
export type {
  DescribeResult, ParamSchema, ParamScope, ParamPersist, ParamAffects, ParamType,
  ParamBucket, ParamSection,
} from './query/describe.js';

/* IR 类型：调用者拼数据时需要，纯类型，运行时零开销 */
export type {
  IR, IRBackground, IRSky, IRAsset, IRItem, IRMaterial, IRTexture, IROverlay, IRLight, IRLights, IREnv,
  IRAtmosphere, IRFog, IRFogAperture, IRSurface, IRPattern,
  LengthUnit, UpAxis, LightType, SurfaceBase,
} from './ir/types.js';
