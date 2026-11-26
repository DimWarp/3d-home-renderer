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

     每一项都按像素足迹淡出。年轮/导管孔这类**单频**结构用一个 fade 就够；
     扭曲、细丝、导管孔都是 fbm，必须走 h3dFbmLod — 它逐层判断能不能采，
     否则 4 层 fbm 里 8× 频的那两层永远在超采样，远处就是编织网格。

     淡出后的收敛目标是"这块料平均是什么颜色"：年轮平均下来约 30% 是晚材，
     所以 late 淡到 0.30；fbm 淡到 0.5（均值）。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float fRing = h3dFade2(vec2(0.0, uP.x), fp);   // 年轮是"横条"，只有 y 向有频率
    float fPor  = h3dFade2(vec2(24.0, 520.0), fp);

    float warp = (h3dFbmLod(st * vec2(2.0, 6.0), vec2(2.0, 6.0), 4, uSeed, fp) - 0.5) * 2.0 * uP.y;
    float wv = st.y * uP.x + warp
             + 0.35 * sin(st.x * 6.2831853 + h3dFbmLod(st * vec2(1.0, 3.0), vec2(1.0, 3.0), 2, uSeed, fp) * 3.0);
    float ring = fract(wv);
    float late = h3dSstep(0.45, 0.85, ring) * (1.0 - h3dSstep(0.90, 1.0, ring));
    late = mix(0.30, late, fRing);

    float fig = h3dFbmLod(st * vec2(3.0, 40.0), vec2(3.0, 40.0), 4, uSeed, fp);
    float t = clamp(late * 0.7 + (fig - 0.5) * 0.6, 0.0, 1.0);

    float por = h3dSstep(1.0 - uP.z, 1.0,
                         h3dVNoise(st * vec2(24.0, 520.0), vec2(24.0, 520.0), uSeed));
    por *= fPor;
    float k = 0.9 + 0.2 * h3dFbmLod(st * vec2(1.0, 5.0), vec2(1.0, 5.0), 3, uSeed, fp);

    vec3 c = mix(uC0, uC1, t);
    col = (c + (uC2 - c) * por * 0.55) * k;
    rough = uP.w + por * 0.18 + late * 0.04;
    /* 高度也要带限。颜色那边的 por 乘了 fPor，但这里没有——
       导管孔 520 周期在掠射角下像素间乱跳，dFdx(h) 又被除以每像素世界距离，
       放大成一棋盘格法线（强光下像一层砂纸）。

       三个高度项各走各的淡出，且要比颜色更早收：
        · late：年轮边，fRing 已经算好；
        · fig：h3dFbmLod 会按剩余权重归一化，所以远处**对比度不降**，
          直接拿它的高度求导就是在画噪声法线。另外用 h3dFade 压一次；
        · por：乘 fPor。
       淡到 0 而不是均值：高度是起伏，看不见的起伏就是平的。 */
    float fFigH = h3dFade(40.0, fp);
    h = (late - 0.30) * 0.35 * fRing
      + (fig - 0.5) * 0.25 * fFigH
      - por * 0.9;
  }
`;

const GENERIC = /* glsl */ `
  /* 兜底基底：没有专属结构，只有一层很细的微起伏 + 轻微的色调浮动。
     存在的意义是让"调用者自己给的贴图/纯色"也有表面颗粒，不至于像塑料。
     uP = [基准粗糙度, 颗粒强度] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float n = h3dFbmLod(st * vec2(9.0), vec2(9.0), 3, uSeed, fp);
    float m = h3dFbmLod(st * vec2(2.5), vec2(2.5), 2, uSeed, fp);
    col = uC0 * (0.95 + 0.10 * (n - 0.5) * 2.0);
    rough = clamp(uP.x + (n - 0.5) * 0.10, 0.02, 1.0);
    h = ((n - 0.5) * 0.7 + (m - 0.5) * 0.3) * uP.y;
  }
`;

const PLASTER = /* glsl */ `
  /* 石灰洗 / 涂料墙面。参考场景 k=14 的做法，参数原样保留：
     uP = [斑驳强度, 颗粒强度, 底色调回比例, 基准粗糙度]，配色 C0 底 / C1 深 / C2 浅。

     关键在那两个**斜向矩阵**：把噪声沿某个方向拉长，画面上就是一道道带流挂感的
     竖向斑驳，而不是均匀的砂面。
       q1 = (6x+2y, -4x+12y) → 沿 (2,12) 方向拉长，接近重力方向
       q2 = (-3x+6y,  8x+4y) → 反向斜切，把斑块的边打碎
     权重 .5/.3/.2 送进 sstep(.25,.75) 才会切出"斑块"；直接混是渐变，墙就像脏了。

     为什么旋转之后还能平铺：fbm 每层 per 与坐标同步翻倍，条件化简成
     "Δ 能被初始 per 整除"。q1 在 x+1 时增量 (6,-4)×(2,4)=(12,-16)，12%2=0、
     -16%4=0；q2 增量 (-3,8)×(3,4)=(-9,32)，-9%3=0、32%4=0。
     矩阵元素与 per 同乘一个系数时这个关系恒成立，所以整体缩放频率不会破平铺。

     频率**不要**抬：这一层在 2.4m 的块里是"1.1m 尺度的柔和流挂"。乘 2 之后
     同样的结构缩到 55cm，不再是墙面斑驳，而是像墙纸的横向刷痕，远景连成竖带。
     想延长重复周期只能放大 size。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float big = h3dFbmLod(st * 2.0, vec2(2.0), 6, uSeed, fp);
    /* 先把坐标扭一下：没刷匀的石灰，斑块边缘不会是规整的圆 */
    float wx = st.x + (h3dFbmLod(st * 3.0 + 0.1, vec2(3.0), 3, uSeed, fp) - 0.5) * 0.2;
    float wy = st.y + (h3dFbmLod(st * 3.0 + 0.6, vec2(3.0), 3, uSeed, fp) - 0.5) * 0.2;
    float s1 = h3dFbmLod(vec2(6.0 * wx + 2.0 * wy, -4.0 * wx + 12.0 * wy), vec2(2.0, 4.0), 6, uSeed, fp);
    float s2 = h3dFbmLod(vec2(-3.0 * wx + 6.0 * wy, 8.0 * wx + 4.0 * wy), vec2(3.0, 4.0), 5, uSeed, fp);

    /* 窗口 .25~.75、权重 .5/.3/.2 —— 这套数出来的纹理只有 ±15 个灰阶，
       正是"大面积看不出重复"的本钱。收窄窗口是在跟原始设计对着干。 */
    float k = h3dSstep(0.25, 0.75, big * 0.5 + s1 * 0.3 + s2 * 0.2) * uP.x;
    vec3 c = mix(uC1, uC2, k);
    /* 拉回一点 C0 底色，两块之间才不是生硬拼接 */
    col = c + (uC0 - c) * uP.z;
    rough = uP.w * (1.0 - (s1 - 0.5) * 0.06);

    /* 颗粒：极细的一层起伏，靠细节层（世界空间 22~24/m）出，这里只留一点点 */
    float grain = h3dFbmLod(st * 90.0, vec2(90.0), 2, uSeed, fp);
    col *= 1.0 + (grain - 0.5) * 0.05 * uP.y;
    h = s1 * 0.3 + big * 0.15 + (grain - 0.5) * 0.03;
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
  /* 墙面：一块料 2.4~2.6m。repeat 不到两次才看不出重复，
     但块太大又会让 1024 级的分辨率不够——2.6 是参考场景试出来的中间值 */
  limewash: {
    size: [2.6, 2.6],
    params: [1.0, 1.0, 0.30, 0.93],
    colors: ['#d4bf9e', '#bfa681', '#e3d2b6'],
    bump: 0.004,
    glsl: PLASTER,
  },
  plaster: {
    size: [2.6, 2.6],
    params: [1.0, 1.0, 0.30, 0.94],
    colors: ['#d8d2c8', '#c4beb3', '#e6e0d6'],
    bump: 0.004,
    glsl: PLASTER,
  },
};

/** 同一个结构走不同配色：这些名字直接复用 oak 的 GLSL */
export const BASE_ALIASES: Record<string, string> = {
  walnut: 'oak',
  darkwood: 'oak',
  whiteoak: 'oak',
  /* 涂料一族共用石灰洗的结构，只有配色不同：涂料墙的"质感"本来就是这个 */
  clay: 'limewash',
  paint: 'plaster',
};

export function resolveBase(name: string): BaseDef | null {
  const key = BASE_ALIASES[name] ?? name;
  return BASES[key] ?? null;
}
