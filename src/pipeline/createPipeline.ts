/**
 * 后处理管线：主渲染 → AO(½) → 雾/光轴(¼) → 合成(AO×雾×景深) → 辉光(½) → 调色 → 输出。
 *
 * 顺序照参考场景。三处顺序有物理含义，不能随便调：
 * - AO 与雾在合成里做，且 **AO 先乘、雾后叠**（转角处不该连着空气一起变黑）
 * - 辉光与调色都在**色调映射之前**（线性空间），否则是在压缩过的曲线上二次弯折
 * - 景深放在合成里，这样焦外也能拿到"弥散圆范围内的平均 AO"
 */
import {
  Color, DepthTexture, HalfFloatType, NearestFilter, UnsignedIntType, Vector2, Vector3, Vector4,
  WebGLRenderTarget,
  type Camera, type Object3D, type PerspectiveCamera, type Scene, type WebGLRenderer,
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GradeShader } from './gradeShader.js';
import { AOShader } from './aoShader.js';
import { FogShader } from './fogShader.js';
import { CompositeShader } from './compositeShader.js';
import { DepthAwarePass, ScaledPass } from './passes.js';
import { FrameTiming, type StatsOptions, type TimingSnapshot } from './timing.js';
import type { NormalizedFog } from '../ir/normalize.js';

export interface PipelineParams {
  /** 辉光：强度 / 半径 / 阈值 */
  bloom: [number, number, number];
  /** 辉光缓冲的分辨率比例（0.5 = 半分辨率起算） */
  bloomScale: number;
  /** 关掉辉光整趟 pass（强度为 0 仍会跑 5 级 mip） */
  bloomOn: boolean;
  /** AO 缓冲比例 */
  aoScale: number;
  /** AO 采样半径（米） */
  aoRadius: number;
  /** AO 强度，0 = 关闭 */
  aoStrength: number;
  /** 雾缓冲比例 */
  fogScale: number;
  /** 关掉雾与光轴整趟 pass（IR 里 density=0 时也会自动关） */
  fogOn: boolean;
  /** 调色开关。关掉 = 直接看线性渲染结果，排查偏色/对比用 */
  gradeOn: boolean;
  /** 景深光圈与最大弥散圆（像素） */
  dofAperture: number;
  dofMaxCoC: number;
  dofOn: boolean;
  /**
   * 对焦距离（米）。`'auto'` = 相机指向的场景中心在视线上的投影。
   *
   * 为什么必须可覆盖：自动对焦只认识包围盒中心，遇上"贴着墙看表面细节"
   * 或者"想把纵深压平"的机位就完全不对。调用者拿着 OrbitControls，
   * 它知道 `controls.target` 在哪，比库里的包围盒准得多。
   */
  dofFocus: number | 'auto';
  /**
   * composer 主缓冲的 MSAA 采样数：0 / 2 / 4。
   *
   * 为什么不是 `WebGLRenderer({ antialias: true })`：那个在创建时写死，改不了；
   * 而且开了它以后 three 会**绕过** composer 的离屏缓冲，后期链就白做了。
   * 走 composer 的 `samples` 才能既抗锯齿、又保住 AO/雾/景深，还能运行时切档。
   */
  msaa: number;
}

export const DEFAULT_PIPELINE: PipelineParams = {
  bloom: [0.26, 0.16, 0.8],
  bloomScale: 0.5,
  bloomOn: true,
  aoScale: 0.5,
  aoRadius: 0.62,
  aoStrength: 2.6,
  fogScale: 0.25,
  fogOn: true,
  gradeOn: true,
  dofAperture: 1.6,
  dofMaxCoC: 7,
  /* 景深是气氛项，和雾同理：不替调用者"什么都没说就开"。想要就在 setPipeline 里显式打开。 */
  dofOn: false,
  dofFocus: 'auto',
  /* 默认关：抗锯齿是"更高画质"的选项，不该由库替调用者决定多付 4 倍带宽。
     示例页在 setQuality 里按设备开。 */
  msaa: 0,
};

/**
 * 参数代价分类。describe() 直接引用这里，避免"schema 说 uniform、实现却重建"
 * 这种最伤调用者的谎报（验收 #24）。
 *
 * - uniform：只写 uniform / 下一帧读 params，改它绝不重建 composer。
 * - topology：改 pass 有没有、缓冲多大，必须重建。
 * - mixed：aoStrength 在正值之间是 uniform，跨过 0 时拓扑变（AO pass 摘掉）。
 *   describe() 必须把它标成 regroup，不能许诺"绝不重建"。
 */
export const PIPELINE_UNIFORM_KEYS = [
  'bloom', 'aoRadius', 'dofOn', 'dofAperture', 'dofMaxCoC', 'dofFocus', 'gradeOn',
] as const satisfies readonly (keyof PipelineParams)[];

export const PIPELINE_TOPOLOGY_KEYS = [
  'bloomOn', 'fogOn', 'aoScale', 'fogScale', 'bloomScale',
  /* 改采样数要重建 render target */
  'msaa',
] as const satisfies readonly (keyof PipelineParams)[];

export const PIPELINE_MIXED_KEYS = ['aoStrength'] as const satisfies readonly (keyof PipelineParams)[];

export interface PipelineContext {
  scene: Scene;
  camera: Camera;
  /** 已归一化的空气参数 */
  fog: NormalizedFog;
  /** 场景包围盒：`fog.box` 为空时用它当体积盒 */
  boxMin: Vector3;
  boxMax: Vector3;
  /** 太阳：方向（指向太阳，不是光线传播方向）、颜色、强度 */
  sun: { dir: Vector3; color: Color; intensity: number } | null;
  near: number;
  far: number;
}

export interface Pipeline {
  /**
   * 画一帧。`overlay` 是调用者的叠加层，**在主链输出之后、干净深度上**单独渲染：
   * 它因此不被场景里任何东西遮挡，只被自己放进去的深度代理遮挡（自遮挡）。
   * 叠加层不进 AO/雾/辉光/调色 —— 它本来就是"画在画面上的提示"，不是场景几何。
   */
  render(dt: number, overlay?: Object3D | null): void;
  setSize(width: number, height: number): void;
  /**
   * 就地改参数（不动缓冲与 pass 拓扑）。只能改 uniform 级的：
   * 光圈、弥散、对焦、AO 强度、辉光强度、调色开关。
   * 开关 pass 得重建管线，那是 HomeRenderer.setPipeline 的事。
   */
  setParams(patch: Partial<PipelineParams>): void;
  /**
   * 太阳快照改了（调光 / 换色 / 换方向）时同步雾色与光轴。
   * 只写 uniform，不重建 pass，也不碰几何。
   */
  setSun(sun: PipelineContext['sun']): void;
  /** 最近一帧的统计（composer 逐 pass 会重置 info，所以在末尾取一次） */
  readonly frame: { calls: number; triangles: number };
  /**
   * 主缓冲（composer 的 renderTarget1）的实际像素尺寸 —— **GPU 真正画了多大一张图**。
   *
   * 它和 `canvas.width` 不是一回事：canvas 是 CSS × 像素比，主缓冲由 composer 自己维护，
   * 改 `dprCap` 时如果谁忘了把新比例传下去，两边就会分叉（画面被放大糊一屏，开销却一克没少）。
   * 排查填充率问题时先看这个数。
   */
  readonly buffer: { width: number; height: number };
  /**
   * 帧耗时分段统计（M4-4）。`passes` 的键集随当时的 pass 链走
   * （关 bloom 就没有 bloom 段）；shadow / resize 由 HomeRenderer 在外面量好合并。
   * GPU 列需要 `EXT_disjoint_timer_query_webgl2`，不支持时恒为 null。
   */
  readonly timing: TimingSnapshot;
  /** 统计开关：enabled 关 CPU 全套（清空窗口），gpu 只关 GPU 查询（省驱动开销，CPU 照常） */
  setStats(opts: StatsOptions): void;
  dispose(): void;
}

function attachDepth(rt: { depthTexture: DepthTexture | null }, w: number, h: number): void {
  const dt = new DepthTexture(w, h, UnsignedIntType);
  dt.minFilter = NearestFilter;
  dt.magFilter = NearestFilter;
  rt.depthTexture = dt;
}

/** 窗口平面 → (法向, 面内两轴)。u/v 轴序与 IR 文档一致 */
function apertureAxes(axis: 'x' | 'y' | 'z'): [Vector3, Vector3, Vector3] {
  if (axis === 'x') return [new Vector3(1, 0, 0), new Vector3(0, 0, 1), new Vector3(0, 1, 0)];
  if (axis === 'y') return [new Vector3(0, 1, 0), new Vector3(1, 0, 0), new Vector3(0, 0, 1)];
  return [new Vector3(0, 0, 1), new Vector3(1, 0, 0), new Vector3(0, 1, 0)];
}

export function createPipeline(
  renderer: WebGLRenderer,
  ctx: PipelineContext,
  paramsIn: PipelineParams = DEFAULT_PIPELINE,
): Pipeline {
  const params: PipelineParams = { ...paramsIn };
  const { scene, camera } = ctx;
  /* 主缓冲自己建：默认那个 samples=0，接不了 MSAA。type 与 three 的默认保持一致
     （HalfFloatType，后期链在线性空间里走）。 */
  const size = renderer.getDrawingBufferSize(new Vector2());
  const composer = new EffectComposer(renderer, new WebGLRenderTarget(size.x, size.y, {
    type: HalfFloatType,
    samples: Math.max(0, Math.round(params.msaa)),
  }));

  // 两个主缓冲都挂深度：AO / 雾 / 景深都要读深度，场景渲染时顺带填好
  attachDepth(composer.renderTarget1, size.x, size.y);
  attachDepth(composer.renderTarget2, size.x, size.y);

  const scenePass = new RenderPass(scene, camera);
  composer.addPass(scenePass);

  /* ── 分段计时（M4-4）：包住每个 pass 的 render，顺手排 GPU 查询 ──
     键集随拓扑走：关掉的 pass 不在 segmentNames 里，snapshot 就没有这个键。
     主渲染的 GPU 时间里含阴影 pass（阴影发生在 renderer.render 内部，
     TIME_ELAPSED 查询不许嵌套，拆不出来）；CPU 侧阴影由 HomeRenderer 单独包。 */
  const timing = new FrameTiming(renderer.getContext());
  const timed = (name: string, pass: { render: (...args: never[]) => void }): void => {
    const orig = pass.render.bind(pass);
    pass.render = (...args: never[]) => {
      timing.cpuBegin(name);
      orig(...args);
      timing.cpuEnd(name);
    };
  };
  timed('scene', scenePass);
  const segmentNames: string[] = ['scene'];

  /* ── AO（半分辨率） ───────────────────────────── */
  const aoOn = params.aoStrength > 0;
  const ao = new ScaledPass(AOShader, params.aoScale, camera);
  ao.uniforms.uRadius!.value = params.aoRadius;
  ao.uniforms.uStrength!.value = params.aoStrength;
  if (aoOn) {
    timed('ao', ao);
    segmentNames.push('ao');
    composer.addPass(ao);
  }

  /* ── 雾 / 光轴（¼ 分辨率） ────────────────────── */
  const fogParams = ctx.fog;
  const fogOn = params.fogOn && fogParams.density > 0;
  const fog = new ScaledPass(FogShader, params.fogScale, camera);
  const fu = fog.uniforms;
  fu.uDensity.value = fogParams.density;
  fu.uShaftGain.value = fogParams.shaftGain;
  fu.uUniform.value = fogParams.uniform;
  fu.uBoxMin.value = (fogParams.box ? new Vector3(...fogParams.box[0]) : ctx.boxMin.clone());
  fu.uBoxMax.value = (fogParams.box ? new Vector3(...fogParams.box[1]) : ctx.boxMax.clone());
  if (fogParams.aperture) {
    const [n, u, v] = apertureAxes(fogParams.aperture.axis);
    fu.uWinNormal.value = n;
    fu.uWinU.value = u;
    fu.uWinV.value = v;
    fu.uWinAt.value = fogParams.aperture.at;
    (fu.uWinRect.value as Vector4).fromArray(fogParams.aperture.rect);
    fu.uWinSoft.value = fogParams.aperture.softness;
    fu.uHasWin.value = 1;
  } else {
    fu.uHasWin.value = 0;
  }
  if (fogOn) {
    timed('fog', fog);
    segmentNames.push('fog');
    composer.addPass(fog);
  }

  /* ── 合成（AO × 雾 × 景深） ────────────────────── */
  const composite = new DepthAwarePass(CompositeShader);
  const cu = composite.uniforms as typeof CompositeShader.uniforms;
  cu.tAO.value = ao.rt.texture;
  cu.tFog.value = fog.rt.texture;
  cu.uAOStrength.value = aoOn ? 1 : 0;
  cu.uFogOn.value = fogOn ? 1 : 0;
  cu.uNear.value = ctx.near;
  cu.uFar.value = ctx.far;
  cu.uDofOn.value = params.dofOn ? 1 : 0;
  cu.uAperture.value = params.dofAperture;
  cu.uMaxCoC.value = params.dofMaxCoC;

  /* 雾色 = 空气本色 + 太阳染上的 22%；光束色 = 太阳色（亮度跟太阳强度走：
     黄昏是暖橙的一束，入夜就基本收掉，否则窗户都不亮了空气里还在淌蓝光） */
  const hazeBase = new Color(fogParams.haze);
  const paintSun = (sun: PipelineContext['sun']): void => {
    const sunColor = sun ? sun.color : new Color('#ffffff');
    const sunK = sun ? Math.min(1, Math.max(0, sun.intensity / 2.6)) : 1;
    (cu.uHaze.value as Color).copy(sunColor).multiplyScalar(0.22).add(hazeBase);
    (cu.uGlowTint.value as Color).copy(sunColor).multiplyScalar(sunK);
    if (sun) {
      (fu.uSunDir.value as Vector3).copy(sun.dir).normalize();
      (fu.uSunColor.value as Vector3).set(sunColor.r, sunColor.g, sunColor.b);
    }
  };
  paintSun(ctx.sun);
  timed('composite', composite);
  segmentNames.push('composite');
  composer.addPass(composite);

  /* ── 辉光（半分辨率起算） ─────────────────────── */
  const [strength, radius, threshold] = params.bloom;
  const bloom = new UnrealBloomPass(new Vector2(1, 1), strength, radius, threshold);
  if (params.bloomOn) {
    const bloomSetSize = UnrealBloomPass.prototype.setSize;
    bloom.setSize = function setSize(w: number, h: number) {
      bloomSetSize.call(this, Math.max(1, Math.round(w * params.bloomScale)), Math.max(1, Math.round(h * params.bloomScale)));
    };
    timed('bloom', bloom);
    segmentNames.push('bloom');
    composer.addPass(bloom);
  }

  const grade = new ShaderPass(GradeShader);
  grade.uniforms.uOn!.value = params.gradeOn ? 1 : 0;
  timed('grade', grade);
  segmentNames.push('grade');
  composer.addPass(grade);

  const output = new OutputPass();
  timed('output', output);
  segmentNames.push('output');
  composer.addPass(output);

  /* 传 **CSS 尺寸**：composer.setSize 内部会乘 pixelRatio。早先这里传的是像素尺寸，
     pixelRatio=1 时看不出差别，一旦调用者设了 dpr 就是"再乘一遍"。 */
  const cssSize = renderer.getSize(new Vector2());
  composer.setSize(cssSize.x, cssSize.y);

  /* 调试钩子：只有调用者主动设置 globalThis.__H3D_DEBUG 才暴露内部 pass，
     用来在示例页里把某一张缓冲直接贴到屏幕上（排查 AO/雾/景深用）。 */
  if ((globalThis as { __H3D_DEBUG?: boolean }).__H3D_DEBUG) {
    (globalThis as { __h3d?: unknown }).__h3d = { renderer, composer, ao, fog, composite, bloom, grade, camera };
  }

  const frame = { calls: 0, triangles: 0 };
  const camPos = new Vector3();
  const camDir = new Vector3();
  const center = ctx.boxMin.clone().add(ctx.boxMax).multiplyScalar(0.5);
  const dbSize = new Vector2();

  const syncDepthSize = (w: number, h: number): void => {
    for (const rt of [composer.renderTarget1, composer.renderTarget2]) {
      if (!rt.depthTexture) continue;
      rt.depthTexture.image.width = w;
      rt.depthTexture.image.height = h;
      rt.depthTexture.needsUpdate = true;
    }
  };

  return {
    frame,
    get buffer(): { width: number; height: number } {
      /* 读活值：主缓冲会被 setSize 换掉，缓存一份就会报出旧尺寸 */
      return { width: composer.renderTarget1.width, height: composer.renderTarget1.height };
    },
    get timing(): TimingSnapshot {
      return timing.snapshot(segmentNames);
    },
    render(dt: number, overlay?: Object3D | null): void {
      // 每帧更新相机相关量：AO 反投影、景深对焦、雾的时间与反投影矩阵
      const cam = camera as PerspectiveCamera;
      const u = ao.uniforms;
      u.uVP.value.multiplyMatrices(cam.matrixWorld, cam.projectionMatrixInverse);
      u.uCamPos.value.setFromMatrixPosition(cam.matrixWorld);

      camPos.setFromMatrixPosition(cam.matrixWorld);
      cam.getWorldDirection(camDir);
      /* 对焦：默认压在"相机看向的场景中心"。没有控制器可以问，
         就取包围盒中心在视线方向上的投影；中心跑到相机背后时退回直线距离。
         调用者给了固定距离（贴着看材质、或者故意压平纵深）就用它的。 */
      const along = center.clone().sub(camPos).dot(camDir);
      cu.uFocus.value = typeof params.dofFocus === 'number'
        ? params.dofFocus
        : (along > 0.1 ? along : camPos.distanceTo(center));
      cu.uNear.value = cam.near;
      cu.uFar.value = cam.far;

      fu.uTime.value += Math.max(0, dt);
      fu.uProjInv.value.copy(cam.projectionMatrixInverse);
      fu.uCamWorld.value.copy(cam.matrixWorld);

      renderer.getDrawingBufferSize(dbSize);
      cu.uRes.value.copy(dbSize);
      cu.uAOTexel.value.set(1 / Math.max(1, ao.rt.width), 1 / Math.max(1, ao.rt.height));
      cu.uFogTexel.value.set(1 / Math.max(1, fog.rt.width), 1 / Math.max(1, fog.rt.height));

      timing.poll();           // 收上一帧排下的 GPU 查询结果（结果晚 1~2 帧）

      renderer.info.reset();   // 一帧一次，否则统计会跨帧累加
      timing.submitBegin();
      timing.gpuFrameBegin();
      composer.render(dt);
      /* 叠加层单独一遍：主链已经落到画布，这里**清掉深度**再画。
         所以它不被场景里任何几何遮挡，只被自己放进来的深度代理遮挡（自遮挡）；
         代价是不吃 AO/雾/辉光/调色 —— 对"画在画面上的提示"正是想要的。
         阴影必须临时停掉，否则这遍 render 会把整套 shadow map 再跑一次。 */
      if (overlay) {
        const prevAutoClear = renderer.autoClear;
        const prevShadowAuto = renderer.shadowMap.autoUpdate;
        /* info.autoReset 默认 true：不关掉，这遍 render 会把主链的统计清空，
           frame.calls / drawCalls 就只剩叠加层那两笔了 */
        const prevInfoAuto = renderer.info.autoReset;
        renderer.autoClear = false;
        renderer.info.autoReset = false;
        renderer.shadowMap.autoUpdate = false;
        renderer.clearDepth();
        renderer.render(overlay, camera);
        renderer.shadowMap.autoUpdate = prevShadowAuto;
        renderer.info.autoReset = prevInfoAuto;
        renderer.autoClear = prevAutoClear;
      }
      timing.gpuFrameEnd();
      timing.submitEnd();
      frame.calls = renderer.info.render.calls;
      frame.triangles = renderer.info.render.triangles;
    },
    setSize(width: number, height: number): void {
      /* EffectComposer 在构造时把 pixelRatio **抄了一份**（`_pixelRatio`），之后 setSize
         用的都是抄下来那份。改 `setQuality({dprCap})` 时 canvas 缩小了，这里仍按旧比例乘，
         于是主缓冲、AO、雾、辉光全都停在旧分辨率上 —— 画面变糊，开销一点没省
         （实测：3840² → 1920² 后 scene pass 依旧 13ms）。先把抄的那份对齐再算尺寸。
         three 精确锁在 0.187.0，字段名稳定；真改了就在下面兜底重算。 */
      const c = composer as unknown as { _pixelRatio?: number };
      const pr = renderer.getPixelRatio();
      if (typeof c._pixelRatio === 'number' && Math.abs(c._pixelRatio - pr) > 1e-6) {
        c._pixelRatio = pr;
      }
      composer.setSize(width, height);
      const s = renderer.getDrawingBufferSize(new Vector2());
      syncDepthSize(s.x, s.y);
    },
    setParams(patch: Partial<PipelineParams>): void {
      Object.assign(params, patch);
      /* aoRadius 原本漏了：describe() 标它 uniform，改了却只有重建才生效。
         acceptance #24 要的就是"标 uniform 的真不重建且真生效"。 */
      if (patch.aoRadius !== undefined) ao.uniforms.uRadius!.value = patch.aoRadius;
      if (patch.aoStrength !== undefined) ao.uniforms.uStrength!.value = patch.aoStrength;
      if (patch.dofOn !== undefined) cu.uDofOn.value = patch.dofOn ? 1 : 0;
      if (patch.dofAperture !== undefined) cu.uAperture.value = patch.dofAperture;
      if (patch.dofMaxCoC !== undefined) cu.uMaxCoC.value = patch.dofMaxCoC;
      if (patch.gradeOn !== undefined) grade.uniforms.uOn!.value = patch.gradeOn ? 1 : 0;
      if (patch.bloom) {
        bloom.strength = patch.bloom[0];
        bloom.radius = patch.bloom[1];
        bloom.threshold = patch.bloom[2];
      }
      /* dofFocus 只存进 params，下一帧 render 会读到 */
    },
    /** 太阳改了（`setLights` 调光/换色/换方向）：只重写雾色与光轴的几个 uniform */
    setSun(sun: PipelineContext['sun']): void {
      paintSun(sun);
    },
    setStats(opts: StatsOptions): void {
      if (opts.gpu === true) timing.gpuOn = true;
      else if (opts.gpu === false) { timing.gpuOn = false; timing.clearGpu(); }
      if (opts.enabled === true) timing.cpuOn = true;
      else if (opts.enabled === false) { timing.cpuOn = false; timing.clear(); }
    },
    dispose(): void {
      ao.dispose();
      fog.dispose();
      bloom.dispose();
      grade.dispose();
      composite.dispose();
      output.dispose();
      composer.dispose();
    },
  };
}
