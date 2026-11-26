/**
 * 内建程序化基底。每个基底 = 一段 `h3dSurf(st, col, rough, h)` 的 GLSL +
 * 缺省参数（一块料多大、调色板、凹凸强度）。
 *
 * 参数语义按基底定义，写进 README 的材质表；**不要**给调用者暴露更多旋钮
 * （架构文档 §8.1：对外只有尺度和强度）。
 *
 * 这里只放"结构"，不放具体配色：配色来自 IR 的 `surface.colors`，
 * 于是同一个 oak 既能做蜜色橡木也能做胡桃木。
 */

export interface BaseDef {
  /** 一块料的缺省尺寸（米） */
  size: [number, number];
  /** 缺省参数，语义见各基底的注释 */
  params: number[];
  /** 缺省调色板（sRGB hex），元素个数按需，最多 3 个 */
  colors: string[];
  /** 凹凸强度基准（法线扰动系数） */
  bump: number;
  glsl: string;
}

const OAK = /* glsl */ `
  /* 木材：C0 早材浅 / C1 晚材深 / C2 导管孔
     uP = [环数, 扭曲强度, 导管比例, 基准粗糙度]
     频率都写成"一块料之内几个周期"，一块料 = size 米：
       · 2 / 6    扭曲场（横向疏、纵向密，年轮才不是直线）
       · 3 / 40   顺纹细丝，拉成丝而不是圆斑
       · 24 / 520 导管孔，极细的一排排短横线
     导管孔同时把高度往下压 0.9：它是凹进去的沟，不是浅斑点。

     每一项都按像素足迹淡出到它的**平均值**，不是淡出到 0：
     远处这一层看不见时，画面应该收敛成"这块料平均是什么颜色"，
     而不是变成一片均匀的亮色。年轮平均下来约 30% 是晚材，所以 late 淡到 0.30。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float fRing = h3dFade(uP.x, fp);
    float fFig  = h3dFade(40.0, fp);
    float fPor  = h3dFade(520.0, fp);

    float warp = (h3dFbm(st * vec2(2.0, 6.0), vec2(2.0, 6.0), 4, uSeed) - 0.5) * 2.0 * uP.y;
    float wv = st.y * uP.x + warp
             + 0.35 * sin(st.x * 6.2831853 + h3dFbm(st * vec2(1.0, 3.0), vec2(1.0, 3.0), 2, uSeed) * 3.0);
    float ring = fract(wv);
    float late = h3dSstep(0.45, 0.85, ring) * (1.0 - h3dSstep(0.90, 1.0, ring));
    late = mix(0.30, late, fRing);

    float fig = mix(0.5, h3dFbm(st * vec2(3.0, 40.0), vec2(3.0, 40.0), 4, uSeed), fFig);
    float t = clamp(late * 0.7 + (fig - 0.5) * 0.6, 0.0, 1.0);

    float por = h3dSstep(1.0 - uP.z, 1.0,
                         h3dVNoise(st * vec2(24.0, 520.0), vec2(24.0, 520.0), uSeed));
    por *= fPor;
    float k = 0.9 + 0.2 * h3dFbm(st * vec2(1.0, 5.0), vec2(1.0, 5.0), 3, uSeed);

    vec3 c = mix(uC0, uC1, t);
    col = (c + (uC2 - c) * por * 0.55) * k;
    rough = uP.w + por * 0.18 + late * 0.04;
    /* 年轮凸起、导管凹下：一处压 0.9 才是"沟" */
    h = (late - 0.30) * 0.35 + (fig - 0.5) * 0.25 - por * 0.9;
  }
`;

const GENERIC = /* glsl */ `
  /* 兜底基底：没有专属结构，只有一层很细的微起伏 + 轻微的色调浮动。
     存在的意义是让"调用者自己给的贴图/纯色"也有表面颗粒，不至于像塑料。
     uP = [基准粗糙度, 颗粒强度] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float f = h3dFade(9.0, fp);
    float n = mix(0.5, h3dFbm(st * vec2(9.0), vec2(9.0), 3, uSeed), f);
    float m = mix(0.5, h3dFbm(st * vec2(2.5), vec2(2.5), 2, uSeed), f);
    col = uC0 * (0.95 + 0.10 * (n - 0.5) * 2.0);
    rough = clamp(uP.x + (n - 0.5) * 0.10, 0.02, 1.0);
    h = ((n - 0.5) * 0.7 + (m - 0.5) * 0.3) * uP.y;
  }
`;

export const BASES: Record<string, BaseDef> = {
  generic: {
    size: [1, 1],
    params: [0.85, 0.12],
    colors: ['#ffffff'],
    bump: 0.006,
    glsl: GENERIC,
  },
  oak: {
    size: [1.6, 0.4],
    params: [14, 0.9, 0.12, 0.46],
    colors: ['#c99a62', '#93612e', '#6a431f'],
    bump: 0.020,
    glsl: OAK,
  },
};

/** 同一个结构走不同配色：这些名字直接复用 oak 的 GLSL */
export const BASE_ALIASES: Record<string, string> = {
  walnut: 'oak',
  darkwood: 'oak',
  whiteoak: 'oak',
};

export function resolveBase(name: string): BaseDef | null {
  const key = BASE_ALIASES[name] ?? name;
  return BASES[key] ?? null;
}
