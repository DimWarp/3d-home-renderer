/**
 * 程序化表面 → 贴图（离屏烘焙）。
 *
 * 为什么烘焙：解析式 shader 每像素要跑几十次 hash，而且**没有 mipmap**——
 * 掠射角下高频残留成摩尔纹/锯齿，MSAA 管不了片元函数内部的走样。贴图有硬件
 * mipmap + 各向异性过滤，远处自动收敛成平均色，这才是"细腻"的来源。
 *
 * 为什么不把 GLSL 翻译成 JS：内核有 16 个、上千行，翻译一遍必然和原实现漂移。
 * 这里直接**用现有的内核 GLSL 离屏渲染**到 render target，再读回成贴图——
 * 内核代码一行不改，烘焙结果与解析式逐像素一致（只差 fwidth 带限，见下）。
 *
 * 三件必须绕开的坑：
 * 1. **带限**：内核用 `fwidth(st)` 判断"这一层还采不采得住"。烘焙时 st 是 0~1 的
 *    贴图坐标，fwidth=1/S，带限会认为所有频率都采得住（正是我们要的），但如果
 *    真把 fwidth 传进去，512 分辨率下 520 周期的导管孔会被判成"采不动"而淡掉。
 *    所以整段 shader 里的 `fwidth(` 被替换成 `h3dBakeZero(`（恒返回 0），带限恒等 1。
 * 2. **颜色空间**：内核输出线性色，8bit RT 直接存会丢掉暗部层次。这里在 shader 里
 *    手动做 linear→sRGB 编码，RT 用线性格式（不做二次编码），读回的字节就是 sRGB 值；
 *    建纹理时标 `SRGBColorSpace`，采样时 three 自动解码回线性，和内核输出对上。
 * 3. **粗糙度**：three 的 `roughnessMap` 读 **G 通道**，所以单独出一张 aux 图
 *    （G=粗糙度，R=高度留作调试）。不能塞进颜色图的 A 通道——那个读不到。
 *
 * 缓存按「内核 + 颜色 + 参数 + seed + bump」做 key：同一块料铺在十个物件上只烤一次。
 */
import {
  Color, DataTexture, LinearFilter, LinearMipmapLinearFilter, Mesh, OrthographicCamera,
  PlaneGeometry, RGBAFormat, RepeatWrapping, Scene, ShaderMaterial, SRGBColorSpace,
  UnsignedByteType, Vector2, Vector4, WebGLRenderTarget, type Texture, type WebGLRenderer,
} from 'three';
import { NOISE_GLSL, SURFACE_HEADER } from './noise.js';
import { woodShape } from './bases.js';
import { kernelOf, type BaseDef } from './bases.js';

/** 烘焙用的"一块料"分辨率。512 是 sense 的取值：1.6m 的料 → 3.1mm/像素，
 *  再高一倍只会让首次烘焙慢一倍、显存翻倍，画面上分辨不出来。 */
const BAKE_SIZE = 512;

/** 缓存条目上限（不释放被淘汰项，见 bake 里的说明） */
const MAX_ENTRIES = 48;

export interface BakeSpec {
  def: BaseDef;
  /** sRGB 调色板，最多 4 个（缺的用最后一个补） */
  colors: string[];
  /** 基底专属参数 */
  params: number[];
  seed: number;
  /** 凹凸强度倍数（1 = 基底基准），决定 normalScale */
  bump: number;
}

export interface BakedSurface {
  /** RGB = sRGB 颜色 */
  map: Texture;
  /** G = 粗糙度 */
  aux: Texture;
  /** 切线空间法线 */
  normalMap: Texture;
  /** 法线强度（烘焙时按基底 bump 算好，§8.8 的 normalScale 乘在它上面） */
  normalScale: number;
}

const VERT = /* glsl */ `
varying vec2 vBakeUv;
/* SURFACE_HEADER 声明了这个 varying（内核在正常渲染时用它）：烘焙的片元里
   引用了同一个 header，顶点侧就必须提供同名 varying，否则链接失败、整张图全黑
   （而且 three 只在控制台打一行，很容易漏）。烘焙时它没有语义，给 uv 即可。 */
varying vec2 vUvM;
void main() {
  vBakeUv = uv;
  vUvM = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** 精确的 linear→sRGB（不是 1/2.2 近似：暗部层次全靠这段） */
const LIN2SRGB = /* glsl */ `
vec3 h3dLin2Srgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(0.41666667)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}`;

function fragmentFor(kernelGlsl: string, mode: 'color' | 'aux'): string {
  const body = mode === 'color'
    ? 'gl_FragColor = vec4(h3dLin2Srgb(clamp(col, 0.0, 1.0)), 1.0);'
    /* 高度无量纲、可能为负：按 ±1 映射到 0~1。它只用来算法线，8bit 够；
       粗糙度按原值放 G 通道，three 的 roughnessMap 读的就是 G。 */
    : 'gl_FragColor = vec4(clamp(h * 0.5 + 0.5, 0.0, 1.0), clamp(rough, 0.0, 1.0), 0.0, 1.0);';

  /* fwidth 替换必须在**拼接之后**做：NOISE_GLSL 和内核里都有 fwidth */
  return `
varying vec2 vBakeUv;
vec2 h3dBakeZero(vec2 x) { return vec2(0.0); }
${NOISE_GLSL}
${SURFACE_HEADER}
/* uSeed 不在 SURFACE_HEADER 里（正常渲染时由 inject 的片元前缀单独声明），
   烘焙这边得自己补：内核每一个噪声调用都要它。 */
uniform float uSeed;
${kernelGlsl}
${LIN2SRGB}
void main() {
  vec3 col; float rough; float h;
  h3dSurf(vBakeUv, col, rough, h);
  ${body}
}`.replace(/\bfwidth\s*\(/g, 'h3dBakeZero(');
}

/** 从高度场（0~1 编码）用中心差分算切线空间法线 */
function normalFromHeight(height: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const at = (x: number, y: number): number => {
    const xi = ((x % size) + size) % size;
    const yi = ((y % size) + size) % size;
    return height[(yi * size + xi) * 4]! / 255;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      /* 跨 2 纹素差分；强度交给材质的 normalScale（§8.8 的法线强度乘在它上面） */
      const dx = at(x + 1, y) - at(x - 1, y);
      const dy = at(x, y + 1) - at(x, y - 1);
      const nx = -dx, ny = -dy, nz = 1;
      const len = Math.hypot(nx, ny, nz) || 1;
      const i = (y * size + x) * 4;
      out[i] = Math.round((nx / len * 0.5 + 0.5) * 255);
      out[i + 1] = Math.round((ny / len * 0.5 + 0.5) * 255);
      out[i + 2] = Math.round((nz / len * 0.5 + 0.5) * 255);
      out[i + 3] = 255;
    }
  }
  return out;
}

function makeTexture(data: Uint8Array, srgb: boolean, aniso: number): DataTexture {
  const tex = new DataTexture(data, BAKE_SIZE, BAKE_SIZE, RGBAFormat, UnsignedByteType);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.anisotropy = aniso;
  tex.flipY = false;
  if (srgb) tex.colorSpace = SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export interface SurfaceBaker {
  bake(spec: BakeSpec): BakedSurface;
  /** 缓存条目数（诊断用） */
  readonly size: number;
  dispose(): void;
}

export function createSurfaceBaker(renderer: WebGLRenderer): SurfaceBaker {
  const cache = new Map<string, BakedSurface>();
  let scene: Scene | null = null;
  let camera: OrthographicCamera | null = null;
  let quad: Mesh | null = null;
  let rt: WebGLRenderTarget | null = null;
  /* 各向异性上限跟着设备走：写死 8 在弱 GPU 上会被静默夹掉，白设 */
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const ensure = (): void => {
    if (scene && rt) return;
    scene = new Scene();
    camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
    quad = new Mesh(new PlaneGeometry(2, 2));
    quad.frustumCulled = false;
    scene.add(quad);
    rt = new WebGLRenderTarget(BAKE_SIZE, BAKE_SIZE, {
      format: RGBAFormat,
      type: UnsignedByteType,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
    });
  };

  const renderPass = (
    kernelGlsl: string, mode: 'color' | 'aux',
    colors: string[], params: number[], seed: number,
  ): Uint8Array => {
    ensure();
    const mat = new ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: fragmentFor(kernelGlsl, mode),
      uniforms: {
        /* st 是 0~1 的贴图坐标，uSize 保持 1：内核里 `st / uSize` 就是 st 本身 */
        uSize: { value: new Vector2(1, 1) },
        uC0: { value: new Color(colors[0]!) },
        uC1: { value: new Color(colors[1]!) },
        uC2: { value: new Color(colors[2]!) },
        uC3: { value: new Color(colors[3]!) },
        uP: { value: new Vector4(params[0]!, params[1]!, params[2]!, params[3]!) },
        uBump: { value: 1 },
        uRoughAdd: { value: 0 },
        uSeed: { value: seed },
        /* 木材内核的形状常量必须在这里给：ShaderMaterial 没声明的 uniform 上传为 0，
           于是烘焙出来的贴图里 `warp = 0`、顺纹对比 = 0 —— 年轮退化成一组平行细线，
           而且怎么拖形状滑杆都是同一张图（缓存键变了，烤出来的却一样）。
           `inject.ts` 那边给的是实时渲染用的，烘焙走的是这条独立的 shader，两处都要有。 */
        uWd: { value: new Vector4(...woodShape().slice(0, 4)) },
        uWd2: { value: new Vector4(...woodShape().slice(4)) },
      },
      depthTest: false,
      depthWrite: false,
    });
    quad!.material = mat;
    /* 保存并恢复：烘焙发生在 setScene 中途，不能把调用者的渲染状态带跑 */
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(rt);
    renderer.render(scene!, camera!);
    const out = new Uint8Array(BAKE_SIZE * BAKE_SIZE * 4);
    renderer.readRenderTargetPixels(rt!, 0, 0, BAKE_SIZE, BAKE_SIZE, out);
    renderer.setRenderTarget(prevTarget);
    mat.dispose();
    return out;
  };

  return {
    get size() { return cache.size; },
    bake(spec: BakeSpec): BakedSurface {
      const kernel = kernelOf(spec.def);
      const key = [
        spec.def.kernel, spec.colors.join(','), spec.params.join(','),
        spec.seed, spec.bump,
        /* 形状常量（临时调参期会变）：不进键的话改了形状还是命中旧贴图，
           表现就是"拖滑杆没反应"。固化后这一项是常量，留着无害。 */
        woodShape().join(','),
      ].join('|');
      const hit = cache.get(key);
      if (hit) return hit;

      const colors = spec.colors.slice(0, 4);
      while (colors.length < 4) colors.push(colors[colors.length - 1] ?? '#ffffff');
      const params = spec.params.slice(0, 4);
      while (params.length < 4) params.push(0);

      const colorData = renderPass(kernel.glsl, 'color', colors, params, spec.seed);
      const auxData = renderPass(kernel.glsl, 'aux', colors, params, spec.seed);
      const normalData = normalFromHeight(auxData, BAKE_SIZE);

      const baked: BakedSurface = {
        map: makeTexture(colorData, true, aniso),
        aux: makeTexture(auxData, false, aniso),
        normalMap: makeTexture(normalData, false, aniso),
        /* 基底出厂 bump（0.004~0.03 量级）× 30：把"高度梯度"标定到看起来
           和解析式同强度的法线。§8.8 的法线强度在这之上再乘。 */
        normalScale: Math.max(0.05, Math.min(4, spec.bump * 30)),
      };
      /* 上限只管**缓存条目数**，淘汰时**不能 dispose**：被挤出去的那条可能正被某个
         材质引用（它只有 cache 这一份索引，没有反向引用计数），dispose 掉画面直接变黑。
         所以这里只从缓存里移除，真正的释放统一放在 dispose()（那时整个渲染器都要没了）。
         48 条 × 约 4MB ≈ 200MB 封顶，一个人把 29 个基底试一遍也到不了。 */
      if (cache.size >= MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, baked);
      return baked;
    },
    dispose(): void {
      for (const b of cache.values()) {
        b.map.dispose(); b.aux.dispose(); b.normalMap.dispose();
      }
      cache.clear();
      quad?.geometry.dispose();
      rt?.dispose();
      scene = null; camera = null; quad = null; rt = null;
    },
  };
}
