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
import { kernelOf, resolveBase } from './bases.js';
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
}

export interface Extensions {
  surface?: SurfaceSpec | null;
  detail?: DetailSpec | null;
  pattern?: NormalizedPattern | null;
  /** 纹样层强度 0~1（§8.8 overlayStrength/100）。缺省 1 */
  patternAmount?: number;
  /** 几何 uv 一个单位等于多少米。基底和拼缝层共用 */
  uvMeters?: [number, number];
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

/** 纹样层的"空"值：uPatAmt=0 时它算出来 cover=0 / height=0 / tint=1，画面无变化 */
const EMPTY_PATTERN: NormalizedPattern = {
  kind: 'tile', cell: [1, 1], offset: 0, jitter: 0, seam: 0.001, depth: 0, tint: 0, color: '#000000',
};

/** 补齐到 n 个，缺的用最后一个补（和参数表里的写法一致） */
function pad<T>(arr: T[], n: number, fallback: T): T[] {
  const out = arr.slice(0, n);
  while (out.length < n) out.push(out.length ? out[out.length - 1]! : fallback);
  return out;
}

export function applyExtensions(mat: MeshStandardMaterial, ext: Extensions): boolean {
  const surface = ext.surface ?? null;
  const detail = ext.detail && ext.detail.amount > 0 && ext.detail.scale > 0 ? ext.detail : null;
  const pattern = ext.pattern ?? null;
  const instanced = ext.instanced === true;
  const glass = ext.glass === true;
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
    uDetScale: { value: detail?.scale ?? 0 },
    uDetAmount: { value: detail?.amount ?? 0 },
    uDetAspect: { value: new Vector4(...(detail?.aspect ?? [1, 1, 1]), 0) },
    uDetRot: { value: detail?.rotation ?? 0 },
    ...(patternReady
      ? patternUniforms(pattern ?? EMPTY_PATTERN, pattern ? (ext.patternAmount ?? 1) : 0) ?? {}
      : {}),
  };

  mat.defines = { ...(mat.defines ?? {}), H3D_SURFACE: '' };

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
    colors,
    params,
    pattern,
    /** 纹样层是否常驻（有基底就常驻，只是 uPatAmt=0 时不生效，patch 才能直接开） */
    patternReady: pattern !== null,
    /** 当前纹样（patch 换算 overlayScale 时要按 kind 的出厂格子算） */
    overlay: pattern ? { kind: pattern.kind, scale: 1, strength: ext.patternAmount ?? 1 } : null,
    /** 整体凹凸的基准频率 / 强度（unevenness* 是它们的倍率） */
    detail: detail ? { scale: detail.scale, amount: detail.amount } : null,
  };

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\n  varying vec3 vH3dWPos;\n  varying vec2 vUvM;\n  uniform vec2 uUvMeters;\n  uniform float uTexScale;\n  uniform float uTexRot;'
          + (instanced ? INST_VERT_PARS : ''),
      )
      /* `uv` 属性由 three 无条件声明，不需要 USE_UV，所以没有贴图的材质也能拿到；
         世界坐标在 begin_vertex 之后算，合批过的几何本来就是世界坐标，乘单位阵不变 */
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        /* §8.8 贴图层缩放 / 旋转：作用在**整个 UV** 上（基底图案与拼缝/纹样一起动），
           绕 0.5 中心转 —— 是"整块料在转"，不是每个格子各转各的。
           放在顶点里做一次，比在片元里每处 st 各转一遍省，也不会漏掉拼缝层。 */
        vec2 h3dUvC = uv - 0.5;
        float h3dTc = cos(uTexRot);
        float h3dTs = sin(uTexRot);
        vec2 h3dUvR = vec2(h3dTc * h3dUvC.x - h3dTs * h3dUvC.y,
                           h3dTs * h3dUvC.x + h3dTc * h3dUvC.y) + 0.5;
        vUvM = h3dUvR * uUvMeters * uTexScale;
        vH3dWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
          + (instanced ? INST_VERT_SET : ''),
      );

    const head = `${NOISE_GLSL}\n${surface ? SURFACE_HEADER : ''}\n${surface ? kernelOf(def!).glsl : ''}\n${patternReady ? PATTERN_GLSL : ''}`;

    let fs = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>\n  varying vec3 vH3dWPos;\n  uniform float uSeed;\n  uniform float uDetScale;\n  uniform float uDetAmount;\n  uniform float uDetRot;\n  uniform vec4 uDetAspect;\n${head}`
        + (instanced ? INST_FRAG_PARS : '')
        + (glass ? GLASS_FRAG_PARS : ''),
    );

    /* ① 基底 + 拼缝：颜色、粗糙度、高度一次算完，后两处复用。
       拼缝放在基底之后：缝要压在木纹上面，而不是被木纹调制。 */
    let colorBlock = '#include <color_fragment>';
    if (surface) {
      colorBlock += `
          vec2 h3dSt = vUvM / uSize;
          vec3 h3dCol;
          float h3dRough;
          float h3dH;
          h3dSurf(h3dSt, h3dCol, h3dRough, h3dH);
          diffuseColor.rgb *= h3dCol;`;
    }
    if (patternReady) {
      colorBlock += `
          float h3dPatCover;
          float h3dPatHalo;
          float h3dPatHeight;
          float h3dPatTint;
          h3dPattern(vUvM, h3dPatCover, h3dPatHalo, h3dPatHeight, h3dPatTint);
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
          /* 基底给曲线，uRoughAdd 是 §8.8「粗糙度」的偏移（0 = 原样） */
          roughnessFactor = clamp(h3dRough + uRoughAdd, 0.02, 1.0);`,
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
    /* 法线扰动：坡度必须除以"每像素走过多少世界距离"，否则同样 1cm 的起伏
       远处几乎看不见、近处炸开。dFdx 必须无条件求值（非一致控制流里是未定义行为）。
       基底和拼缝各贡献一份高度，加在一起求一次导 —— 分开求导再相加是等价的，
       但只除一次 h3dFp 更省，也不容易出现两份坡度各自爆掉。 */
    if (surface || patternReady) {
      const height = [
        surface ? 'dFdx(h3dH) * uBump' : null,
        patternReady ? 'dFdx(h3dPatHeight)' : null,
      ].filter(Boolean).join(' + ');
      const heightY = [
        surface ? 'dFdy(h3dH) * uBump' : null,
        patternReady ? 'dFdy(h3dPatHeight)' : null,
      ].filter(Boolean).join(' + ');
      fs = fs.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
          {
            vec3 h3dPos = -vViewPosition;
            vec2 h3dFp = vec2(max(length(dFdx(h3dPos)), 1e-4), max(length(dFdy(h3dPos)), 1e-4));
            vec2 h3dSlope = vec2(${height}, ${heightY}) / h3dFp;
            float h3dSl = length(h3dSlope);
            if (h3dSl > 1.0) h3dSlope *= 1.0 / h3dSl;
            normal = normalize(normal - vec3(h3dSlope, 0.0));
          }`,
      );
    }

    /* ② 细节层：世界空间噪声。着色器里所有 dFdx 都在条件外先算好——
       放进 if 里就是非一致控制流，ANGLE 会返回垃圾导数、法线全乱、整面墙发黑。 */
    if (detail) {
      fs = fs.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        {
          /* 带限：把"每像素在世界空间走过多少"按各轴的实际频率折成噪声周期数。
             只看向量长度是不够的——uDetAspect 把噪声压扁以后（木纹 x 向只有 0.2），
             拿最大轴一起淡出会把还能分辨的方向也糊掉；反过来，只按基频淡出，
             第二层 3.7× 的高频还在超采样，就是远处地板那块"编织网格"的来源。
             所以两层各算各的 LOD，最后按剩余权重归一化，收敛到均值而不是褪色。 */
          /* 整体凹凸旋转：绕竖直轴转"噪声体"的采样坐标。
             噪声本身是 3D 的，所以墙上、地上都成立；转到哪儿都不会拉断平铺。 */
          float h3dCr = cos(uDetRot);
          float h3dSr = sin(uDetRot);
          vec3 h3dWp0 = vec3(h3dCr * vH3dWPos.x - h3dSr * vH3dWPos.z, vH3dWPos.y,
                             h3dSr * vH3dWPos.x + h3dCr * vH3dWPos.z);
          vec3 h3dFq = uDetScale * uDetAspect.xyz;
          vec3 h3dSx = abs(dFdx(h3dWp0)) * h3dFq;
          vec3 h3dSy = abs(dFdy(h3dWp0)) * h3dFq;
          float h3dCpp = max(max(h3dSx.x, h3dSy.x), max(h3dSx.y, h3dSy.y));
          h3dCpp = max(h3dCpp, max(h3dSx.z, h3dSy.z));
          float h3dL1 = 1.0 - smoothstep(0.18, 0.52, h3dCpp);
          float h3dL2 = 1.0 - smoothstep(0.18, 0.52, h3dCpp * 3.7);
          float h3dW1 = 0.70 * h3dL1;
          float h3dW2 = 0.30 * h3dL2;
          float h3dWt = h3dW1 + h3dW2;
          float h3dD = uDetAmount * min(h3dWt, 1.0);

          vec3 h3dWp = h3dWp0 * uDetScale * uDetAspect.xyz;
          float h3dN1 = h3dVNoise3(h3dWp, uSeed);
          float h3dN2 = h3dVNoise3(h3dWp * 3.7 + 19.3, uSeed);
          float h3dHh = (h3dN1 * h3dW1 + h3dN2 * h3dW2) / max(h3dWt, 1e-4);

          vec2 h3dFpx = vec2(max(length(dFdx(vH3dWPos)), 1e-4), max(length(dFdy(vH3dWPos)), 1e-4));
          /* 梯度取**带限之后**的高度：拿原始 N1 求导会把已经淡掉的频率
             又通过 dFdx 放回法线里，远处整片噪声法线（发黑）就是这么来的 */
          vec2 h3dDslope = vec2(dFdx(h3dHh), dFdy(h3dHh)) / h3dFpx * (0.002 * h3dD);
          float h3dDl = length(h3dDslope);
          if (h3dDl > 0.15) h3dDslope *= 0.15 / h3dDl;   // 掠射角下会爆到几十，法线会被甩到背面
          normal = normalize(normal - vec3(h3dDslope, 0.0));

          diffuseColor.rgb *= mix(1.0 - 0.09 * h3dD, 1.0 + 0.09 * h3dD, h3dHh);
          /* h3dD = 0（这一层驻底看不见了）时必须回到 1.0，不能留 0.88 的偏置 */
          roughnessFactor = clamp(roughnessFactor * mix(1.0, 0.88 + 0.24 * h3dHh, h3dD), 0.02, 1.0);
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
