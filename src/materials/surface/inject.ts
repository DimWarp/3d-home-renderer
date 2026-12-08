/**
 * 把程序化表面注入一个 MeshStandardMaterial。
 *
 * 两层，可以单独用也可以叠加：
 * - **基底（surface）**：UV 空间的图案，回答"这块料是什么"（年轮、织纹、石纹）。
 *   按 `一块料多少米` 铺，所以铺到地板和茶几上密度一致。
 * - **细节（detail）**：世界空间的微起伏，回答"这块料表面糙不糙"。不依赖 UV，
 *   所以合批之后跨物体仍然连成一片，接缝处不会断。
 *
 * 只用一个 `onBeforeCompile`：两层的注入点相同，分成两个会互相覆盖。
 *
 * 为什么用字符串替换而不是自写 ShaderMaterial：我们要的正是 three 那套 PBR
 * （IBL、区域光、阴影、色调映射），重写等于把这些全部复制一遍还得跟着升级。
 * 替换虽然脆，但它脆在编译期——换版本立刻报错，不会悄悄画错。
 */
import { Color, Vector2, Vector4, type MeshStandardMaterial } from 'three';
import { NOISE_GLSL, SURFACE_HEADER } from './noise.js';
import { kernelOf, resolveBase, woodShape } from './bases.js';
import type { BakedSurface } from './bake.js';
import { PATTERN_GLSL, patternUniforms } from '../pattern.js';
import type { NormalizedPattern } from '../../ir/normalize.js';

export interface SurfaceSpec {
  /** 基底 id，见 BASES */
  base: string;
  /** 一块料多少米 */
  size: [number, number];
  /** 调色板（sRGB），最多三个；缺的沿用最后一个 */
  colors: (string | number)[];
  /** 基底专属参数 */
  params: number[];
  seed: number;
  /** 凹凸强度倍数（1 = 基底基准） */
  bump: number;
  /** 贴图层缩放（§8.8 textureScale，乘在 UV 上；程序化基底也吃这一项） */
  texScale?: number;
  /** 贴图层旋转（弧度，绕 UV 中心；§8.8 textureRotation） */
  texRotation?: number;
  /**
   * 粗糙度偏移（0 = 基底自己的曲线）。
   * §8.8 的「粗糙度」是绝对值，但各种料的粗糙度不是常数（木有导管孔、皮革有裂纹），
   * 所以落库时取"绝对值 − 基底出厂值"当偏移量：基平面仍是原来的起伏，整体挪到目标值。
   */
  roughnessOffset?: number;
  /** 这件物件的 UV：0~1 跨越多少米 */
  uvMeters: [number, number];
}

export interface DetailSpec {
  /** 每米多少个噪声周期（涂料 22 / 木 30 / 石 26 / 地毯 85） */
  scale: number;
  /** 强度，0 = 关 */
  amount: number;
  /** 各向异性：木纹沿板长方向拉成丝，不是圆斑 */
  aspect: [number, number, number];
  /** 整体凹凸旋转（弧度，绕竖直轴转噪声体；§8.8 unevennessNormalTextureRotation） */
  rotation: number;
  /**
   * 基准（**未乘** §8.8 的 unevenness 倍率）。
   * patch 的倍率必须乘在它上面 —— 乘在"已含倍率的值"上，会让"存盘 → 重开 → 再拖"
   * 把上一次的倍率叠进去（拖两次 2× 得到 4×，而面板上写着 2×）。
   */
  base?: { scale: number; amount: number };
}

export interface Extensions {
  surface?: SurfaceSpec | null;
  /**
   * 烘焙好的基底贴图。有它时**不再注入内核 GLSL**，颜色/粗糙度走采样 ——
   * 像素成本从「几十次 hash」降到「两次采样」，并拿到硬件 mipmap/aniso。
   * 没有它（例如 node 环境没有 WebGLRenderer）时退回解析式，行为不变。
   */
  baked?: BakedSurface | null;
  detail?: DetailSpec | null;
  pattern?: NormalizedPattern | null;
  /** 纹样层强度 0~1（§8.8 overlayStrength/100）。缺省 1 */
  patternAmount?: number;
  /** 几何 uv 一个单位等于多少米。基底和拼缝层共用 */
  uvMeters?: [number, number];
  /**
   * 内建材质不吃资产自己的 uv，改吃 `uv1`（构建期按顶点法线做的**米制**盒式投影）。
   *
   * 为什么：GLB 的 uv 是给文件贴图的摊平图（atlas 岛、任意尺度与朝向）。拿它铺木纹，
   * 同一块料在柜门上和在茶几上会变成两种大小，板缝也会跟着摊平图的接缝乱走。
   */
  uvBox?: boolean;
  /** 这个材质会挂在 InstancedMesh 上：注入 `aSurf`（逐实例粗糙度/金属度乘数） */
  instanced?: boolean;
  /**
   * 玻璃：在片元里按菲涅耳改写 alpha 与颜色。
   *
   * 参数全部复用基底通道（`uP` / `uC0` / `uC1`），不另开 uniform —— 这样
   * `patch({op:'materialParams', params})` 与换 colors 对玻璃一样生效，
   * 不需要为"玻璃"再长一条参数通道。
   */
  glass?: boolean;
}

/* 玻璃的菲涅耳段。注入点在 `#include <normal_fragment_maps>` 之后：那里 `normal`
   （视图空间）与 `vViewPosition` 都已就绪，而 `diffuseColor.a` 要到
   `opaque_fragment` 才被用掉。
   用自有 define `H3D_GLASS`，理由同 `H3D_INSTANCED`：别赌 three 的宏在片元前缀里存在。 */
const GLASS_FRAG_PARS = '\n#ifdef H3D_GLASS\n  /* 玻璃用基底通道：uP.x 反射强度 / uP.z 边缘青绿 / uP.w 正面不透，uC1 边缘色 */\n#endif';
const GLASS_FRAG_USE = `
#ifdef H3D_GLASS
  {
    /* 菲涅耳：正面（N·V≈1）几乎全透，掠射角（N·V≈0）几乎全反射。
       五次方是 Schlick 近似，玻璃的反射曲线恰好贴着它。
       但 Schlick 在 N·V=1 时给 0，而真实玻璃正面的反射率是 **4%**（n≈1.5 的 F0）——
       缺了这 4%，玻璃在正视角下会彻底"消失"，只剩桌腿提醒你这里有块板。 */
    float h3dNv = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
    float h3dF = 0.04 + 0.96 * pow(1.0 - h3dNv, 5.0);
    h3dF = clamp(h3dF * uP.x, 0.0, 1.0);
    /* uP.w = 正面基础不透明度（0 = 全透，0.05 是"有一点玻璃感"）；掠射角补到 1 */
    diffuseColor.a = clamp(mix(uP.w, 1.0, h3dF), 0.0, 1.0);
    /* 双面渲染时背面又叠一层，等于"两个界面各挡一次"，清玻璃会被叠成磨砂。
       真实玻璃两个界面的反射并不相加，所以背面只保留一半。 */
    if (!gl_FrontFacing) diffuseColor.a *= 0.5;
    /* 边缘青绿：真实玻璃厚处的光程更长，会偏绿 */
    diffuseColor.rgb = mix(diffuseColor.rgb, uC1, h3dF * clamp(uP.z, 0.0, 1.0));
    /* 压掉漫反射：玻璃里几乎没有体积散射，光都透过去了。
       不压的话 IBL 的环境漫反射会把它糊成一块"白塑料"——这正是清玻璃
       和磨砂塑料的分界。剩下的亮度来自菲涅耳反射与背景透过。 */
    diffuseColor.rgb *= 0.55;
  }
#endif`;

/* 逐实例参数（M3-4）：`aSurf` = (粗糙度乘数, 金属度乘数, 预留)。
   只在实例化材质上生效，用**自己的** define `H3D_INSTANCED` 挡住，
   不用 three 的 `USE_INSTANCING` —— 后者只在顶点着色器的前缀里定义，
   片元着色器根本看不到（踩过：顶点侧生效、片元侧整段被跳过，属性白写，画面还看不出来）。
   挡住的意义：同一个材质万一被普通 Mesh 用到，不会去读不存在的 attribute
   （那会读到 0，表现为"粗糙度突然变镜面"这种极难查的错）。 */
const INST_VERT_PARS = '\n#ifdef H3D_INSTANCED\n  attribute vec3 aSurf;\n  varying vec3 vH3dSurf;\n#endif';
const INST_VERT_SET = '\n#ifdef H3D_INSTANCED\n  vH3dSurf = aSurf;\n#endif';
const INST_FRAG_PARS = '\n#ifdef H3D_INSTANCED\n  varying vec3 vH3dSurf;\n#endif';
const INST_FRAG_USE = `
#ifdef H3D_INSTANCED
  /* 乘在材质自己的值后面：材质写 1 时就是"属性说了算"，写别的值时是"属性在它基础上再调" */
  roughnessFactor = clamp(roughnessFactor * vH3dSurf.x, 0.0, 1.0);
  metalnessFactor = clamp(metalnessFactor * vH3dSurf.y, 0.0, 1.0);
#endif`;

/** 只有实例参数、没有基底/细节/拼缝的材质（例如 GLB 原材质）走这条轻量注入 */
export function applyInstanceParams(mat: MeshStandardMaterial): boolean {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>' + INST_VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>' + INST_VERT_SET);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>' + INST_FRAG_PARS)
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>' + INST_FRAG_USE);
  };
  return true;
}

/** 纹样层的"空"值：uPatAmt=0 时它算出来 cover=0 / gradQ=0 / tint=1，画面无变化 */
const EMPTY_PATTERN: NormalizedPattern = {
  kind: 'tile', cell: [1, 1], offset: 0, jitter: 0, rows: 1,
  seam: 0.001, depth: 0, tint: 0, color: '#000000',
  rotate: false, pose: 'none',
};

/** 补齐到 n 个，缺的用最后一个补（和参数表里的写法一致） */
function pad<T>(arr: T[], n: number, fallback: T): T[] {
  const out = arr.slice(0, n);
  while (out.length < n) out.push(out.length ? out[out.length - 1]! : fallback);
  return out;
}

export function applyExtensions(mat: MeshStandardMaterial, ext: Extensions): boolean {
  const surface = ext.surface ?? null;
  const baked = ext.baked ?? null;
  const detail = ext.detail && ext.detail.amount > 0 && ext.detail.scale > 0 ? ext.detail : null;
  const pattern = ext.pattern ?? null;
  const instanced = ext.instanced === true;
  const glass = ext.glass === true;
  const uvBox = ext.uvBox === true;
  if (!surface && !detail && !pattern) return false;
  /* 纹样层在**有基底时始终注入**，只是缺省 uPatAmt=0（不生效）。
     好处：`patch({op:'materialParams', params:{overlayTexture}})` 能把一个
     现在"无纹样"的料直接改成条纹/方格，只改 uniform，不重建材质、不重编译。
     代价：有基底的材质多一段 ~40 行的片元代码（纯色 generic 不付）。 */
  const patternReady = surface !== null || pattern !== null;

  const def = surface ? resolveBase(surface.base) : null;
  if (surface && !def) return false;

  const size: [number, number] = surface
    ? [
        surface.size[0] > 1e-4 ? surface.size[0] : def!.size[0],
        surface.size[1] > 1e-4 ? surface.size[1] : def!.size[1],
      ]
    : [1, 1];
  const colors = pad(surface?.colors.length ? surface.colors : (def?.colors ?? ['#ffffff']), 4, '#ffffff');
  const params = pad(surface?.params.length ? surface.params : (def?.params ?? [0]), 4, 0);
  /* 拼缝层和基底共用同一套米制 uv —— 一个表面只可能有一套物理尺寸 */
  const uvMet: [number, number] = ext.uvMeters ?? surface?.uvMeters ?? [1, 1];

  const uniforms = {
    uSize: { value: new Vector2(size[0], size[1]) },
    uC0: { value: new Color(colors[0]!) },
    uC1: { value: new Color(colors[1]!) },
    uC2: { value: new Color(colors[2]!) },
    uC3: { value: new Color(colors[3] ?? colors[2]!) },
    uP: { value: new Vector4(params[0]!, params[1]!, params[2]!, params[3]!) },
    uSeed: { value: surface?.seed ?? 0 },
    uBump: { value: (def?.bump ?? 0.01) * (surface?.bump ?? 1) },
    uRoughAdd: { value: Math.max(-1, Math.min(1, surface?.roughnessOffset ?? 0)) },
    uTexScale: { value: Math.max(0, surface?.texScale ?? 1) },
    uTexRot: { value: surface?.texRotation ?? 0 },
    uUvMeters: { value: new Vector2(uvMet[0], uvMet[1]) },
    /* 木材内核的形状常量（见 bases.ts 的 WOOD_SHAPE）。
       临时：允许 `globalThis.__H3D_WOOD_SHAPE` 覆盖，用于一次性对比多组参数；
       调定期结束后删掉这段覆盖，只留常量。 */
    uWd: { value: new Vector4(...woodShape().slice(0, 4)) },
    uWd2: { value: new Vector4(...woodShape().slice(4)) },
    uDetScale: { value: detail?.scale ?? 0 },
    uDetAmount: { value: detail?.amount ?? 0 },
    uDetAspect: { value: new Vector4(...(detail?.aspect ?? [1, 1, 1]), 0) },
    uDetRot: { value: detail?.rotation ?? 0 },
    /* 烘焙贴图：有它时基底走采样，内核 GLSL 整段不注入（见 head） */
    ...(baked
      ? { uBakedColor: { value: baked.map }, uBakedAux: { value: baked.aux } }
      : {}),
    ...(patternReady
      ? patternUniforms(pattern ?? EMPTY_PATTERN, pattern ? (ext.patternAmount ?? 1) : 0) ?? {}
      : {}),
  };

  mat.defines = { ...(mat.defines ?? {}), H3D_SURFACE: '' };
  /* 自有 define（理由同 H3D_INSTANCED：别赌 three 的宏在片元前缀里存在）。
     顶点着色器据此把 vUvM/vUvP 的来源从 `uv` 换成 `uv1`。 */
  if (uvBox) mat.defines.H3D_UV_BOX = '';

  /* 运行时调参句柄：patch 的 materialParams 靠它只写 uniform，
     不重建材质、不重编译着色器。基底参数含义随基底不同（uP 四个分量），
     所以把基底名和默认量一起带出去，调用者才知道自己在调什么。 */
  mat.userData.h3d = {
    uniforms,
    base: surface?.base ?? null,
    baseBump: def?.bump ?? 0.01,
    baseRough: def?.roughness ?? 1,
    uvMeters: uvMet,
    size,
    /** 基底是不是走烘焙贴图（诊断/验收用：区分"解析式"和"烘焙"两条路径） */
    baked: Boolean(baked),
    colors,
    params,
    pattern,
    /** 纹样层是否常驻（有基底就常驻，只是 uPatAmt=0 时不生效，patch 才能直接开） */
    patternReady,
    /** 当前纹样（patch 单独改一项时要拿它当基线） */
    overlay: pattern
      ? {
          kind: pattern.kind,
          strength: ext.patternAmount ?? 1,
          /* 逐项工艺量的快照。**格子就是米制绝对值**（固定 1.0 倍率），
             所以直接抄 cell —— patch 单独改一项时，其它项才不会悄悄退回出厂值
             （例如只拖缝宽却把板长从 1.35m 重置回 1.9m）。 */
          tuning: {
            /* 条纹只有一个尺寸（沿 v 的周期）→ 记成 band；其它纹样记长宽 */
            ...(pattern.kind === 'stripe'
              ? { band: pattern.cell[1] }
              : { length: pattern.cell[0], width: pattern.cell[1] }),
            seam: pattern.seam,
            depth: pattern.depth,
            tint: pattern.tint,
            color: pattern.color,
            stagger: pattern.jitter > 0 ? 'random' as const : 'rows' as const,
            rows: pattern.rows,
            /* 随机错缝时 offset 本来就不参与（画面里那个 0 没有意义），不要带进快照 ——
               否则用户把错位方式切到"规则"，会得到"每行错开 0 个板长"= 齐缝，看不懂。 */
            ...(pattern.jitter > 0 ? {} : { dist: pattern.offset }),
            ...(pattern.rotate ? { rotate: true } : {}),
            ...(pattern.pose !== 'none' ? { pose: pattern.pose } : {}),
          },
        }
      : null,
    /** 整体凹凸的基准频率 / 强度（unevenness* 是它们的倍率） */
    detail: detail
      ? {
          scale: detail.scale,
          amount: detail.amount,
          base: detail.base ?? { scale: detail.scale, amount: detail.amount },
        }
      : null,
  };

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\n  varying vec3 vH3dWPos;\n  varying vec2 vUvM;'
          + (patternReady ? '\n  varying vec2 vUvP;' : '')
          /* three 只在有贴图挂到 uv1 时才声明它；盒式投影不一定带这种贴图，自己补一个。
             `#ifndef` 是为了不和 three 的声明撞车（重复声明是编译错误）。 */
          + (uvBox ? '\n#ifdef H3D_UV_BOX\n#ifndef USE_UV1\n  attribute vec2 uv1;\n#endif\n#endif' : '')
          + '\n  uniform vec2 uUvMeters;\n  uniform float uTexScale;\n  uniform float uTexRot;'
          + (instanced ? INST_VERT_PARS : ''),
      )
      /* `uv` 属性由 three 无条件声明，不需要 USE_UV，所以没有贴图的材质也能拿到；
         世界坐标在 begin_vertex 之后算，合批过的几何本来就是世界坐标，乘单位阵不变 */
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        /* §8.8 贴图层旋转：绕 0.5 中心转 —— 是"整块料在转"，不是每个格子各转各的。
           放在顶点里做一次，比在片元里每处 st 各转一遍省。 */
        float h3dTc = cos(uTexRot);
        float h3dTs = sin(uTexRot);
        /* 两套坐标来源：
           · 资产 UV（uv 属性）：绕 0.5 中心转，再乘 uvMeters 换成米；
           · 盒式投影（uv1 属性）：构建期就按位置算好了，单位已经是米 —— 不居中、不再缩放，
             只跟着"贴图层旋转"绕原点转。 */
        #ifdef H3D_UV_BOX
          vec2 h3dUvC = uv1;
          vec2 h3dUvR = vec2(h3dTc * h3dUvC.x - h3dTs * h3dUvC.y,
                             h3dTs * h3dUvC.x + h3dTc * h3dUvC.y);
          vec2 h3dUvMet = h3dUvR;
        #else
          vec2 h3dUvC = uv - 0.5;
          vec2 h3dUvR = vec2(h3dTc * h3dUvC.x - h3dTs * h3dUvC.y,
                             h3dTs * h3dUvC.x + h3dTc * h3dUvC.y) + 0.5;
          vec2 h3dUvMet = h3dUvR * uUvMeters;
        #endif
        /* 两条 uv，差别只有缩放这一项：
           · vUvM（基底 / 烘焙贴图）吃 textureScale —— 拖"贴图缩放"是把这块料的花纹放大；
           · vUvP（拼缝 / 纹样）**不吃** —— 板条多长、砖多大是施工尺寸，不该跟着花纹一起变。
             以前两者共用 vUvM：拖一下贴图缩放，地板上的板缝跟着一起放大/缩小，
             板长从 1.9m 变成 3.8m，看着像换了一种铺法。（旋转是另一回事：整块料在转，
             缝当然跟着转 —— 只有缩放要拆开。） */
        vUvM = h3dUvMet * uTexScale;`
          + (patternReady ? '\n        vUvP = h3dUvMet;' : '') + `
        /* 世界位置。three 是到 project_vertex 才乘 instanceMatrix / batchingMatrix，
           begin_vertex 之后 transformed 还只是"实例前的局部坐标" —— 漏了它们，
           合批实例的世界位置会全叠在原点附近：细节层（世界空间噪声）按实例错位，
           解析梯度反解出来的切基（Tv/Bv）也会集体歪掉。 */
        vec4 h3dWp4 = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          h3dWp4 = instanceMatrix * h3dWp4;
        #endif
        #ifdef USE_BATCHING
          h3dWp4 = batchingMatrix * h3dWp4;
        #endif
        vH3dWPos = (modelMatrix * h3dWp4).xyz;`
          + (instanced ? INST_VERT_SET : ''),
      );

    /* 烘焙过的基底不再注入 SURFACE_HEADER + 内核：颜色/粗糙度改成两次纹理采样。
       NOISE_GLSL 仍要留 —— detail（世界空间凹凸）和 pattern 用的是它里面的噪声。 */
    const head = `${NOISE_GLSL}\n`
      /* 烘焙路径不注入 SURFACE_HEADER（那里面还有 h3dSurf 原型，没有定义会链接失败），
         所以它声明的那几项要自己补：uSize/uRoughAdd 给采样段用，vUvM 给拼缝层用。 */
      + (baked
        ? 'uniform sampler2D uBakedColor;\nuniform sampler2D uBakedAux;\n'
          + 'uniform vec2 uSize;\nuniform float uRoughAdd;\nvarying vec2 vUvM;\n'
        : '')
      + (surface && !baked ? `${SURFACE_HEADER}\n${kernelOf(def!).glsl}\n` : '')
      + (patternReady ? PATTERN_GLSL : '');

    let fs = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>\n  varying vec3 vH3dWPos;`
        + (patternReady ? '\n  varying vec2 vUvP;' : '')
        + '\n  uniform float uSeed;\n  uniform float uDetScale;\n  uniform float uDetAmount;\n  uniform float uDetRot;\n  uniform vec4 uDetAspect;'
        /* 片元里要用它把纹样姿态的位移补回"吃过缩放"的基底 uv（见 base 采样那一段） */
        + (patternReady ? '\n  uniform float uTexScale;' : '')
        + '\n' + head
        + (instanced ? INST_FRAG_PARS : '')
        + (glass ? GLASS_FRAG_PARS : ''),
    );

    /* ① 纹样 + 基底 + 拼缝：颜色、粗糙度、高度一次算完，后两处复用。
       纹样先算：它可能带"每格随机镜像 / 转向"（uPatMir / uPatRot4），
       那是靠**挪基底采样坐标**实现的 —— 必须赶在基底采样之前拿到位移，
       否则基底已经按未镜像的 uv 采完了，镜像是白设的。
       缝要压在木纹上面，所以混色的那一段仍在基底之后。 */
    let colorBlock = '#include <color_fragment>';
    if (patternReady) {
      colorBlock += `
          float h3dPatCover;
          float h3dPatHalo;
          vec2 h3dPatGrad;
          float h3dPatTint;
          /* poseDq：这一格随机镜像/转向带来的基底采样位移（米，**纹样**的 q 空间）。
             缝本身是格边，镜像后仍在原处，所以只有基底纹理跟着动。 */
          vec2 h3dPatDq;
          /* 跟随旋转（人字拼）：基底纹理绕板心转的角度与板心（真实 q 空间，米）。
             它们只用于法线/整体凹凸的世界坐标旋转；颜色走 h3dPatDq 位移。 */
          float h3dPatAngle;
          vec2 h3dPatCenter;
          float h3dPatFade;
          /* 纹样层吃 vUvP（不含贴图缩放）：板长/砖边是施工尺寸，与花纹大小无关 */
          h3dPattern(vUvP, h3dPatCover, h3dPatHalo, h3dPatGrad, h3dPatTint, h3dPatDq,
                     h3dPatAngle, h3dPatCenter, h3dPatFade);
          /* 跟随旋转时，整体凹凸（世界空间噪声）也要跟着板转：
             把"板心到本点的 q 偏移"转 h3dPatAngle，再经切基换回世界位移。
             切基在这里单独求一次（与缝的解析梯度同一套公式）——那是 10 来条指令，
             只在人字拼+跟随旋转的材质上发生。 */
          vec3 h3dDetPos = vH3dWPos;
          if (h3dPatAngle != 0.0) {
            vec2 h3dDqx = dFdx(vUvP);
            vec2 h3dDqy = dFdy(vUvP);
            vec3 h3dDpx = dFdx(vH3dWPos);
            vec3 h3dDpy = dFdy(vH3dWPos);
            float h3dDet0 = h3dDqx.x * h3dDqy.y - h3dDqy.x * h3dDqx.y;
            float h3dSgn0 = h3dDet0 < 0.0 ? -1.0 : 1.0;
            float h3dAd0 = max(abs(h3dDet0), 1e-7);
            vec3 h3dTv0 = (h3dDpx * h3dDqy.y - h3dDpy * h3dDqx.y) * h3dSgn0 / h3dAd0;
            vec3 h3dBv0 = (h3dDpy * h3dDqx.x - h3dDpx * h3dDqy.x) * h3dSgn0 / h3dAd0;
            vec2 h3dDq0 = vUvP - h3dPatCenter;
            float h3dCa = cos(h3dPatAngle);
            float h3dSa = sin(h3dPatAngle);
            vec2 h3dDqr = vec2(h3dCa * h3dDq0.x - h3dSa * h3dDq0.y,
                               h3dSa * h3dDq0.x + h3dCa * h3dDq0.y);
            h3dDetPos += h3dTv0 * (h3dDqr.x - h3dDq0.x) + h3dBv0 * (h3dDqr.y - h3dDq0.y);
          }`;
    }
    if (surface) {
      /* 基底采样坐标：米制 uv，加上纹样姿态的位移（没开镜像/转向时 h3dPatDq = 0）。
         位移是纹样 q 空间的（不含缩放），而基底 uv 吃过了 uTexScale —— 镜像/转向是
         等距变换，"先缩放再镜像" 等于 "先镜像再缩放"，所以把位移同样乘一次缩放即可；
         漏了它，贴图缩放 ≠ 1 时镜像过的板块木纹会错位半块。 */
      colorBlock += baked
        ? `
          vec2 h3dSt = (vUvM + ${patternReady ? 'h3dPatDq * uTexScale' : 'vec2(0.0)'}) / uSize;
          diffuseColor.rgb *= texture2D(uBakedColor, h3dSt).rgb;
`
        : `
          vec2 h3dSt = (vUvM + ${patternReady ? 'h3dPatDq * uTexScale' : 'vec2(0.0)'}) / uSize;
          vec3 h3dCol;
          float h3dRough;
          float h3dH;
          h3dSurf(h3dSt, h3dCol, h3dRough, h3dH);
          diffuseColor.rgb *= h3dCol;`;
    }
    if (patternReady) {
      colorBlock += `
          /* 每块的色差是"同一批料不同块"的色偏，乘在固有色上 */
          diffuseColor.rgb *= h3dPatTint;
          /* 缝是填进去的胶/灰：往缝色上混，不是乘黑。
             乘法永远只能逼近黑，混色才能让缝是棕的、灰的甚至白的（填缝剂）。
             缝深控制混多少；软暗带只给 10%，它是倒角的外缘，不该被染成实心色。 */
          float h3dPatMix = clamp(uPatP.w * (h3dPatCover + h3dPatHalo * 0.10), 0.0, 1.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, uPatColor, h3dPatMix);`;
    }
    fs = fs.replace('#include <color_fragment>', colorBlock);

    if (surface) {
      fs = fs.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
          /* uRoughAdd 是 §8.8「粗糙度」的偏移（0 = 原样）。
             烘焙时曲线在 aux 图的 G 通道里（three 的 roughnessMap 也读 G，
             但这里显式采样：基底和调用者的 roughnessMap 是两回事，不能互相覆盖）。 */
          ${baked
            ? 'roughnessFactor = clamp(texture2D(uBakedAux, h3dSt).g + uRoughAdd, 0.02, 1.0);'
            : 'roughnessFactor = clamp(h3dRough + uRoughAdd, 0.02, 1.0);'}`,
      );
    }
    if (patternReady) {
      fs = fs.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
          /* 缝里的灰浆比木头糙 */
          roughnessFactor = clamp(mix(roughnessFactor, 0.96, h3dPatCover), 0.02, 1.0);`,
      );
    }
    /* 法线扰动。两条来源的**坐标系不一样**，所以分开写：
       · 基底（未烘焙时）：只有高度场，靠 dFdx 求导，坡度必须除以"每像素走过多少
         世界距离"，否则同样 1cm 的起伏远处几乎看不见、近处炸开。
         dFdx 必须无条件求值（非一致控制流里是未定义行为）。
       · 拼缝层：解析梯度（gradQ 是对 q 的斜率，无量纲）→ 用切基反解成世界方向
         → 转视图空间。切基 Tv/Bv = "q 每走 1 米，世界位置走多远"，由一帧的位置差
         和 uv 差反解；平面情况下它是常数，不会像逐像素导数那样在 quad 之间抖。
         这里的 q 是**纹样**的 q（vUvP，不含贴图缩放）—— gradQ 也是对它求的，
         用 vUvM 反解会让坡度差一个 texScale 倍。
         烘焙过的基底高度已经是 normalMap（three 自己在切空间里处理），这里只剩拼缝。 */
    if ((surface && !baked) || patternReady) {
      const parts: string[] = [];
      if (surface && !baked) {
        parts.push(`
          {
            vec3 h3dPos = -vViewPosition;
            vec2 h3dFp = vec2(max(length(dFdx(h3dPos)), 1e-4), max(length(dFdy(h3dPos)), 1e-4));
            vec2 h3dSlope = vec2(dFdx(h3dH) * uBump, dFdy(h3dH) * uBump) / h3dFp;
            float h3dSl = length(h3dSlope);
            if (h3dSl > 1.0) h3dSlope *= 1.0 / h3dSl;
            normal = normalize(normal - vec3(h3dSlope, 0.0));
          }`);
      }
      if (patternReady) {
        parts.push(`
          {
            /* 切基 = dp/dq 的逆。det<0 是 uv 镜像（行列式变号），法线得跟着翻；
               漏了它只有镜像的那一面光照是反的，几乎没人能第一时间想到。 */
            vec3 h3dDpx = dFdx(vH3dWPos);
            vec3 h3dDpy = dFdy(vH3dWPos);
            vec2 h3dDqx = dFdx(vUvP);
            vec2 h3dDqy = dFdy(vUvP);
            float h3dDet = h3dDqx.x * h3dDqy.y - h3dDqy.x * h3dDqx.y;
            float h3dSgn = h3dDet < 0.0 ? -1.0 : 1.0;
            float h3dAd = max(abs(h3dDet), 1e-7);
            vec3 h3dTv = (h3dDpx * h3dDqy.y - h3dDpy * h3dDqx.y) * h3dSgn / h3dAd;
            vec3 h3dBv = (h3dDpy * h3dDqx.x - h3dDpx * h3dDqy.x) * h3dSgn / h3dAd;
            vec3 h3dGw = h3dTv * h3dPatGrad.x + h3dBv * h3dPatGrad.y;
            /* uv 退化（两根轴共线、同一 q 对应多个世界位置）时方向没有意义：
               按 det/(|dqx||dqy|) 这个尺度无关的比值收掉，别拿一个巨大的切基甩法线 */
            float h3dJac = abs(h3dDet) / max(length(h3dDqx) * length(h3dDqy), 1e-9);
            h3dGw *= smoothstep(0.02, 0.15, h3dJac);
            float h3dGl = length(h3dGw);
            if (h3dGl > 1.2) h3dGw *= 1.2 / h3dGl;
            normal = normalize(normal - (viewMatrix * vec4(h3dGw, 0.0)).xyz);
          }`);
      }
      /* 烘焙过的基底还有一张 normalMap：它的 uv 是 `uv × repeat`，repeat 里带了
         贴图缩放，正好等于 `vUvM / uSize`，所以姿态位移要跟基底颜色一样补上缩放。
         只挪颜色不挪法线的话，镜像过的木板会"颜色朝左、光照朝右"——三张贴图必须同一个姿态。
         用 #define 顶掉 varying 的名字（不能给 varying 赋值），采样完再 #undef；
         这样 three 升级换了 chunk 文本也不会悄悄失效。 */
      const nmShift = patternReady && baked
        ? `
          vec2 h3dNmUv = vNormalMapUv + h3dPatDq * uTexScale / uSize;
          #define vNormalMapUv h3dNmUv`
        : '';
      const nmUndef = patternReady && baked ? '\n          #undef vNormalMapUv' : '';
      fs = fs.replace(
        '#include <normal_fragment_maps>',
        `${nmShift}\n          #include <normal_fragment_maps>${nmUndef}\n${parts.join('\n')}`,
      );
    }

    /* ② 细节层（整体凹凸）：世界空间噪声。着色器里所有 dFdx 都在条件外先算好——
       放进 if 里就是非一致控制流，ANGLE 会返回垃圾导数、法线全乱、整面墙发黑。
       这一层照 legacy/scene 的那套：一次足迹带限、粗频段出法线、两个频段调颜色。 */
    if (detail) {
      fs = fs.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        {
          /* 旋转：绕竖直轴转"噪声体"的采样坐标。
             噪声是 3D 的，所以墙上、地上都成立；转到哪儿都不会拉断平铺。
             跟随旋转（人字拼）时，采样坐标换成人字拼切过的世界位置 h3dDetPos；
             像素足迹仍然用原始世界位置算（旋转不改变采样率，用切过的位置反而
             会在板缝处把 LOD 抖一下）。 */
          float h3dCr = cos(uDetRot);
          float h3dSr = sin(uDetRot);
          vec3 h3dDetS = ${patternReady ? 'h3dDetPos' : 'vH3dWPos'};
          /* 噪声场的相位锚定在**换轴前**的世界轴向上：旧(x, y, z) = 新(x, z, −y)。
             噪声是 3D 的，同一物理点在新旧两套世界里的坐标数值不同，直接拿新坐标
             采样会让整面墙的凹凸换一套随机数 —— 换个坐标系不该改变任何像素
             （和 boxUvProjection 那个负号同一个理由）。旋转也按旧口径绕旧 Y
             （也就是竖直轴）做，于是 uDetRot 的正负方向与换轴前一致。 */
          vec3 h3dWo0 = vec3(vH3dWPos.x, vH3dWPos.z, -vH3dWPos.y);
          vec3 h3dWoS = vec3(h3dDetS.x, h3dDetS.z, -h3dDetS.y);
          vec3 h3dWp0 = vec3(h3dCr * h3dWo0.x - h3dSr * h3dWo0.z, h3dWo0.y,
                             h3dSr * h3dWo0.x + h3dCr * h3dWo0.z);
          vec3 h3dWpS = vec3(h3dCr * h3dWoS.x - h3dSr * h3dWoS.z, h3dWoS.y,
                             h3dSr * h3dWoS.x + h3dCr * h3dWoS.z);

          /* 带限：一个像素在世界里跨过的距离超过"最细那一轴"的周期时，噪声已经不是
             细节而是随机数 —— 法线被掰到随机方向、点积变负，整片表面发黑。跟贴图
             mipmap 一样，采样率不够就按足迹收掉。取 aspect 的最大分量定"最细轴"：
             木纹被拉长的那两个方向只是看着粗糙，真正决定采样率的是最密的那一轴。
             （scene 的 cell*0.22~0.85 是实测标定，照抄，别再调。） */
          float h3dFp = max(length(dFdx(h3dWp0)), length(dFdy(h3dWp0)));
          float h3dFine = uDetScale * max(max(uDetAspect.x, uDetAspect.y), uDetAspect.z);
          float h3dCell = 1.0 / max(h3dFine, 1e-3);
          float h3dLod = 1.0 - smoothstep(h3dCell * 0.22, h3dCell * 0.85, h3dFp);
          float h3dD = uDetAmount * h3dLod;

          vec3 h3dWp = h3dWpS * uDetScale * uDetAspect.xyz;
          vec3 h3dG1;
          float h3dN1 = h3dVNoise3G(h3dWp, uSeed, h3dG1);
          float h3dN2 = h3dVNoise3(h3dWp * 3.7 + 19.3, uSeed);

          /* 法线**只吃粗频段**：两个频段都拿去掰法线，近看就是一层电视雪花
             （scene 也是这么取舍的：细的只调固有色）。
             坡度必须除以"每像素走过的世界距离"才是真正的 dh/dx（1/米）：直接用
             屏幕导数会随距离变 —— 同样 1cm 的起伏，远处一个像素跨过半米就几乎不见、
             近处却炸开。
             系数 0.02 是 scene 的标定。这里曾经写成 0.002（弱 10 倍），后果是把强度
             拉到 3~4 才看得见 —— 而 0.09 的颜色调制、±24% 的粗糙度调制会跟着一起
             放大，画面就"脏"了。基线对了，默认值才可能好看。

             坡度走**解析梯度** h3dG1（对噪声坐标 p 的偏导），链式法则乘上"屏幕方向
             上 p 走了多少"（dFdx(h3dWp)，平滑量，quad 导数对它精确）。早先写的是
             dFdx(h3dN1)：屏幕导数按 2×2 像素 quad 求，同一 quad 四个像素拿到同一个
             值，格宽接近 2 像素时整面墙就是 2×2 的马赛克（"二维码"）。 */
          vec2 h3dFpx = vec2(max(length(dFdx(h3dWp0)), 1e-4), max(length(dFdy(h3dWp0)), 1e-4));
          vec2 h3dDslope = vec2(dot(h3dG1, dFdx(h3dWp)), dot(h3dG1, dFdy(h3dWp)))
                         / h3dFpx * (0.02 * h3dD);
          float h3dDl = length(h3dDslope);
          if (h3dDl > 0.6) h3dDslope *= 0.6 / h3dDl;   // 掠射角下会爆到几十，法线会被甩到背面
          /* 缝边两像素把这一层收掉：跟随旋转是"绕板心转"，板心在缝两侧不同，
             噪声采样位置在缝上不连续 → dFdx(噪声) 出尖峰，法线被掰出一排锯齿。
             位置不能改成连续（那样过渡带里导数更大），收**结果**才是对的：
             缝本身是暗的，这一层在那儿本来也看不出来。 */
          h3dDslope *= h3dPatFade;
          normal = normalize(normal - vec3(h3dDslope, 0.0));

          /* 颜色 / 粗糙度的调制是**副作用**（让平面在斜光下不死板），也正是"脏"的
             来源。两条约束：① 系数从 9% 收到 6%；② 跟 h3dD 走但**封顶 0.7** ——
             拖强度时几何（法线）继续长，脏斑不跟着长。 */
          float h3dA = min(h3dD, 0.7) * h3dPatFade;
          float h3dHh = h3dN1 * 0.70 + h3dN2 * 0.30;
          diffuseColor.rgb *= mix(1.0 - 0.06 * h3dA, 1.0 + 0.06 * h3dA, h3dHh);
          /* h3dA = 0（这一层在当前位置看不见了）时必须回到 1.0，不能留 0.9 的偏置 */
          roughnessFactor = clamp(roughnessFactor * mix(1.0, 0.90 + 0.20 * h3dHh, h3dA), 0.02, 1.0);
        }`,
      );
    }

    if (instanced) {
      fs = fs.replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>' + INST_FRAG_USE);
    }

    /* 玻璃放在最后：它要读**已经被基底/细节扰动过**的 normal —— 磨砂玻璃的法线
       起伏应当参与菲涅耳，而不是拿一个几何法线算一遍就完。 */
    if (glass) {
      fs = fs.replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>' + GLASS_FRAG_USE);
    }

    shader.fragmentShader = fs;
  };

  /* 同一套注入代码共用同一个编译产物；参数走 uniform，改参数不触发重编译 */
  mat.customProgramCacheKey = () =>
    `h3d:${surface ? def!.kernel : 'none'}:${detail ? 'd' : '-'}:${patternReady ? 'p' : '-'}`
    + `${glass ? ':g' : ''}${instanced ? ':i' : ''}`;
  mat.needsUpdate = true;
  return true;
}
