/**
 * 内建程序化材质（基底）。
 *
 * **来源**：`3d-home-renderer-example/legacy/scene.html` 的材质目录（14 套 `SURF` 内核 +
 * 那套手工 `plaster()` 平色墙 + 场景自带的深色木器 / 金属）。迁移时保留三样东西：
 * 结构（年轮、层理、绒圈、经纬……）、配色、一块料多大；**删掉**每个内核自带的
 * 四个旋钮（年轮数 / 扭曲 / 导管孔 / 基准粗糙）——那套是"做这批料时用的工艺参数"，
 * 不是调用者该调的。对外能调的参数按架构 §8.8 的六类 × 29 项矩阵来，
 * 见 `materials/params.ts`。
 *
 * 两条实现纪律（和原来一样）：
 * - **解析式求值必须自己抗锯齿**：每层按像素足迹 `fwidth(st)` 淡出，淡到"这一层
 *   的平均值"而不是 0；否则远处出现摩尔纹（拿不到 mipmap 的代价）。
 * - **高度项的带限和颜色分开**：颜色的均值是"这块料平均什么色"，高度的均值是 0
 *   （看不见的起伏就是平的），所以 `h` 里的每一项都要单独乘自己的 fade。
 *
 * 配色来自 IR 的 `surface.colors`（最多 4 个），于是同一个内核既能做蜜色橡木、
 * 也能做胡桃木；这里的 `colors` 只是"这种料出厂时的配色"。
 */

export type MaterialCategory = 'wood' | 'stone' | 'metal' | 'fabric' | 'paint' | 'transparent' | 'generic';

export interface BaseDef {
  /** 六类基底 + generic 兜底。参数「有/无」矩阵按它裁剪（§8.8） */
  category: MaterialCategory;
  /** 共用的 GLSL 内核 id，见 KERNELS */
  kernel: string;
  /** 一块料的缺省尺寸（米） */
  size: [number, number];
  /** 内核参数（**内部**工艺参数，不进 §8.8 的参数面） */
  params: number[];
  /** 缺省调色板（sRGB hex），最多 4 个 */
  colors: string[];
  /** 缺省随机种子（同一内核的不同料用不同种子，避免花纹完全一样） */
  seed: number;
  /** 凹凸强度基准（法线扰动系数） */
  bump: number;
  /** 内核参数的中文名（与 params 一一对应；内部参数，给调试与文档用） */
  labels: string[];
  /** 每个内核参数的建议范围 [min, max, step] */
  ranges: [number, number, number][];
  /** 缺省金属度（只有金属类用得上；其余 0） */
  metalness?: number;
  /** 缺省粗糙度（内核自己写 roughness 的基底忽略它） */
  roughness?: number;
  /** 缺省柔光（丝绒 / 羊毛 / 圈绒）：**材质目录本来带的值** */
  sheen?: number;
  sheenColor?: string;
  /** 缺省清漆（木器 / 皮革）：legacy 目录里的 cc */
  clearcoat?: number;
}

/**
 * 木材内核的**形状常量**（临时：调参期从 `globalThis.__H3D_WOOD_SHAPE` 覆盖）。
 *
 * 这 8 个数决定木纹长什么样，但都不该由终端用户调 —— 它们是"这块料是哪一种木头"。
 * 现在开放出来是为了在一组参数上做视觉对比，选好之后把数值写死回这里、删掉覆盖。
 *
 *   wf / wt   扭曲场在板长 / 板宽方向的周期数（决定年轮包卷的急缓）
 *   wamp      扭曲幅度倍率（缺省 1 = legacy 的 ×uP.y）
 *   w2a       第二项"顺纹波浪"的幅度
 *   w2f / w2g 第二项波浪的频率（板长 / 板宽）
 *   early     早材→晚材的过渡起点（0.45 起变深；小 = 晚材更宽、纹更黑）
 *   figA      顺纹对比度（越大条纹越花）
 */
export const WOOD_SHAPE = {
  wf: 2, wt: 6, wamp: 1, w2a: 0.35,
  w2f: 1, w2g: 3, early: 0.45, figA: 0.6,
} as const;

/**
 * 当前生效的木材形状。缺省是 `WOOD_SHAPE`；存在 `globalThis.__H3D_WOOD_SHAPE`
 * 时逐字段覆盖（临时调参用，固化后删掉这个函数）。
 *
 * 放在这里而不是 inject：**烘焙器也要用**。烘焙按「内核 + 颜色 + 参数 + seed + bump」
 * 做缓存键，形状常量不在键里的话，改了形状仍会命中旧贴图 —— 表现就是"怎么调都没变化"。
 */
export function woodShape(): [number, number, number, number, number, number, number, number] {
  const o = (globalThis as { __H3D_WOOD_SHAPE?: Partial<typeof WOOD_SHAPE> }).__H3D_WOOD_SHAPE ?? {};
  const v = { ...WOOD_SHAPE, ...o };
  return [v.wf, v.wt, v.wamp, v.w2a, v.w2f, v.w2g, v.early, v.figA];
}

/* ───────────────────────────── 内核 ───────────────────────────── */

export const KERNELS: Record<string, { glsl: string; bump: number }> = {};

/** 木材：年轮 + 顺纹 + 导管孔（legacy k=1） */
const WOOD = /* glsl */ `
  /* C0 早材浅 / C1 晚材深 / C2 导管孔；uP = [环数, 扭曲, 导管比例, 基准粗糙]
     频率都写成"一块料之内几个周期"：2/6 扭曲场、3/40 顺纹、24/520 导管孔。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float fRing = h3dFade2(vec2(0.0, uP.x), fp);
    float fPor  = h3dFade2(vec2(24.0, 520.0), fp);

    /* 扭曲场**逐字照抄 legacy/scene.html 的 SURF[1]**：
         warp = fbm(u*2, v*6, ...) * P[1]
       legacy 的 fbm 出 0~1，直接乘 P[1]（0.9），所以扭曲场恒为正、幅度 0~0.9。
       这里曾写成 (fbm-0.5)*uP.y：幅度砍半、相位又整体偏半圈，同一组参数下年轮
       比参考场景平得多。也曾把频率改成 (5,2) 去躲"局部环距被拉宽"（那一小段
       全是早材浅色，看着像白斑）—— 代价是板宽方向只剩 2 个周期，一块 0.4m 的
       板只有两圈年轮，成了大波浪。两者都不如"和参考场景一致"重要，已恢复。

       环距 = 1/(uP.x + d(warp)/dy)，y 方向频率高时局部环距会被拉到 2~3 倍；
       参考场景同样如此，那是这版料本来的样子。 */
    /* 形状常量走 uWd/uWd2（见 WOOD_SHAPE）：调参期可改，缺省值就是 legacy 那一套 */
    float warp = h3dFbmLod(st * uWd.xy, uWd.xy, 4, uSeed, fp) * uP.y * uWd.z;
    float wv = st.y * uP.x + warp
             + uWd.w * sin(st.x * 6.2831853
                           + h3dFbmLod(st * uWd2.xy, uWd2.xy, 2, uSeed, fp) * 3.0);
    float ring = fract(wv);
    float late = h3dSstep(uWd2.z, 0.85, ring) * (1.0 - h3dSstep(0.90, 1.0, ring));
    late = mix(0.30, late, fRing);

    float fig = h3dFbmLod(st * vec2(3.0, 40.0), vec2(3.0, 40.0), 4, uSeed, fp);
    float t = clamp(late * 0.7 + (fig - 0.5) * uWd2.w, 0.0, 1.0);

    float por = h3dSstep(1.0 - uP.z, 1.0,
                         h3dVNoise(st * vec2(24.0, 520.0), vec2(24.0, 520.0), uSeed));
    por *= fPor;
    float k = 0.9 + 0.2 * h3dFbmLod(st * vec2(1.0, 5.0), vec2(1.0, 5.0), 3, uSeed, fp);

    vec3 c = mix(uC0, uC1, t);
    col = (c + (uC2 - c) * por * 0.55) * k;
    rough = uP.w + por * 0.18 + late * 0.04;
    float fFigH = h3dFade(40.0, fp);
    h = (late - 0.30) * 0.35 * fRing
      + (fig - 0.5) * 0.25 * fFigH
      - por * 0.9;
  }
`;

/** 兜底内核：没有专属结构，只有很细的微起伏（纯色 / 金属 / 平涂墙都用它） */
const FLAT = /* glsl */ `
  /* uP = [基准粗糙, 颗粒强度] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float n = h3dFbmLod(st * vec2(9.0), vec2(9.0), 3, uSeed, fp);
    float m = h3dFbmLod(st * vec2(2.5), vec2(2.5), 2, uSeed, fp);
    col = uC0 * (0.95 + 0.10 * (n - 0.5) * 2.0);
    rough = clamp(uP.x + (n - 0.5) * 0.10, 0.02, 1.0);
    h = ((n - 0.5) * 0.7 + (m - 0.5) * 0.3) * uP.y * h3dFade(9.0, fp);
  }
`;

/** 混凝土（legacy k=2）：大团块 + 细颗粒 + 稀疏气孔 + 极淡竖向流痕 */
const CONCRETE = /* glsl */ `
  /* 孔的大小按格心随机值取（.07~.18 格），成孔概率被一层低频噪声调制 ——
     固定半径 + 固定概率的 Worley 一格一孔会排成点阵，铺到墙上就是打孔板。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float fBig = h3dFade(3.0, fp);
    float m = h3dFbmLod(st * 3.0, vec2(3.0), 6, uSeed, fp);
    float cl = h3dFbmLod(st * 9.0 + 0.37, vec2(9.0), 4, uSeed, fp);
    float fSp = h3dFade2(vec2(380.0), fp);
    float sp = mix(0.5, h3dVNoise(st * 380.0, vec2(380.0), uSeed), fSp);
    float dens = h3dFbmLod(st * 4.0, vec2(4.0), 3, uSeed, fp);

    float fW = h3dFadeW(vec2(22.0), fp);
    float f1, f2, wr; vec2 cv;
    h3dWorley(st * 22.0, vec2(22.0), uSeed, f1, f2, wr, cv);
    float rad = 0.07 + 0.11 * wr;
    float thr = 0.30 + dens * 0.55;
    float pit = (1.0 - h3dSstep(rad * 0.55, rad, f1)) * h3dSstep(thr, thr + 0.02, wr) * fW;

    float fStreak = h3dFade2(vec2(4.0, 90.0), fp);
    float streak = h3dSstep(0.55, 1.0, mix(0.5, h3dVNoise(st * vec2(4.0, 90.0), vec2(4.0, 90.0), uSeed), fStreak));

    float k = (0.9 + 0.2 * cl) * (0.93 + 0.14 * sp) * (1.0 - 0.05 * streak);
    vec3 c = mix(uC1, uC2, h3dSstep(0.3, 0.72, m)) * k;
    col = mix(c, uC1 * 0.5, pit * 0.85);
    rough = 0.8 + sp * 0.08;
    h = (m - 0.5) * 0.4 * fBig + (sp - 0.5) * 0.25 * fSp - pit * 1.2;
  }
`;

/** 水磨石（legacy k=3）：浅水泥底 + 两层随机朝向/长宽的碎石 */
const TERRAZZO = /* glsl */ `
  /* 大骨料：格心长出随机朝向、随机长宽的碎石；|qx|/ex 与 |qy|/ey 取大值是菱形，
     再和曼哈顿项取大值削成六边形。只有 18% 的格心长石子，否则是密集马赛克。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float fN1 = h3dFade2(vec2(260.0), fp);
    float n1 = mix(0.5, h3dVNoise(st * 260.0, vec2(260.0), uSeed), fN1);
    float n2 = h3dFbmLod(st * 4.0, vec2(4.0), 3, uSeed, fp);
    float K = (0.95 + 0.1 * n1) * (0.97 + 0.06 * n2);
    vec3 col0 = uC0 * K;

    float fW = h3dFadeW(vec2(8.0), fp);
    float f1, f2, wr; vec2 cv;
    h3dWorley(st * 8.0, vec2(8.0), uSeed, f1, f2, wr, cv);
    float a = wr * 6.2831853;
    vec2 q = vec2(cos(a) * cv.x + sin(a) * cv.y, -sin(a) * cv.x + cos(a) * cv.y);
    float ex = 0.16 + fract(wr * 7.31) * 0.2;
    float ey = 0.11 + fract(wr * 3.17) * 0.2;
    float sd = max(abs(q.x) / ex, abs(q.y) / ey);
    sd = max(sd, (abs(q.x) + abs(q.y)) / (ex + ey) * 1.25);
    float pick = fract(wr * 5.13);
    float chip = (1.0 - h3dSstep(0.93, 1.0, sd)) * h3dSstep(0.18, 0.20, pick) * fW;
    float pk = fract(wr * 11.7);
    vec3 cc = pk < 0.34 ? uC1 : (pk < 0.67 ? uC2 : uC3);
    float kc = 0.82 + 0.36 * fract(wr * 19.3);
    vec3 c = mix(col0, cc * kc, chip);

    float fW2 = h3dFadeW(vec2(24.0), fp);
    float g1, g2, w2; vec2 cv2;
    h3dWorley(st * 24.0 + 0.5, vec2(24.0), uSeed + 3.0, g1, g2, w2, cv2);
    float chip2 = (1.0 - h3dSstep(0.13, 0.17, g1)) * h3dSstep(0.45, 0.47, w2) * fW2;
    float pk2 = fract(w2 * 9.7);
    vec3 cc2 = pk2 < 0.5 ? uC1 : (pk2 < 0.8 ? uC3 : uC2);
    float kc2 = 0.85 + 0.3 * fract(w2 * 3.3);
    col = mix(c, cc2 * kc2, chip2);

    rough = 0.22 + chip * 0.04;
    h = -chip * 0.05 - chip2 * 0.03;
  }
`;

/** 洞石（legacy k=4）：离散沉积层 + 各向异性虫孔 + 方解石白孔 */
const TRAVERTINE = /* glsl */ `
  /* ① 层号 = 扭曲纵坐标 × 30，floor 出"第几层"；层内同色、层界过渡 → 沉积岩而不是水彩。
     ② 层号被噪声推着走：层界起伏、层厚忽厚忽薄、会尖灭。
     ③ 层界压一条细暗缝，每层一点随机高度（台阶）。
     ④ 孔不用 Worley（等距会排成点阵）：各向异性 fbm 的高值岛，横向压扁成虫孔，
        再被密度场掐成一片一片；少数孔用方解石填亮色。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    const float N = 30.0;

    float warp = h3dFbmLod(st * 4.0 + 0.11, vec2(4.0), 5, uSeed, fp);
    float vw = st.y + (warp - 0.5) * 0.11;
    float ptch = h3dFbmLod(st * 2.0 + 0.5, vec2(2.0), 2, uSeed, fp);

    float wq = h3dFbmLod(st * 5.0 + 0.61, vec2(5.0), 2, uSeed, fp);
    float lamS = h3dFbmLod(vec2(st.x * 2.0 + 0.07, vw * 8.0), vec2(2.0, 8.0), 2, uSeed, fp);
    float wq2 = h3dFbmLod(st * 13.0 + 0.17, vec2(13.0), 2, uSeed, fp);
    float f = vw * N + (wq - 0.5) * 1.6 + (wq2 - 0.5) * 0.55;
    float id = floor(f);
    float fr = f - id;
    float tA = h3dHash(vec2(mod(id, N) + 1.0, 91.0), uSeed);
    float tB = h3dHash(vec2(mod(id + 1.0, N) + 1.0, 91.0), uSeed);
    float lamD = tA + (tB - tA) * h3dSstep(0.88, 1.0, fr);
    float tL = clamp(lamS * 0.35 + lamD - 0.12, 0.0, 1.0);
    float ctl = 0.30 + 1.15 * h3dSstep(0.22, 0.78, h3dFbmLod(st * 2.0 + 0.83, vec2(2.0), 2, uSeed, fp));
    tL = 0.5 + (tL - 0.5) * ctl;
    float seam = (1.0 - h3dSstep(0.0, 0.05, min(fr, 1.0 - fr))) * 0.20 * ctl;
    float lam = 0.5 + (tL - 0.5) * (1.0 + 0.5 * ptch);

    float warpV = (h3dFbmLod(st * 3.0 + 0.61, vec2(3.0), 3, uSeed, fp) - 0.5) * 0.30;
    float fRag = h3dFade2(vec2(64.0), fp);
    float rag = (mix(0.5, h3dVNoise(st * 64.0 + 0.5, vec2(64.0), uSeed), fRag) - 0.5) * 0.022;
    float gat = h3dFbmLod(st * 5.0 + 0.43, vec2(5.0), 2, uSeed, fp);
    float gL = h3dSstep(0.34, 0.84, gat) * 0.85 + 0.15;
    float thB = 0.715 - 0.04 * ptch;
    float fHu = h3dFade2(vec2(40.0), fp);
    float hu = (mix(0.5, h3dVNoise(st * 40.0 + 0.7, vec2(40.0), uSeed), fHu) - 0.5) * 0.05;
    float wb = h3dFbmLod(vec2((st.x + hu) * 52.0 + 0.13, (vw + warpV) * 208.0), vec2(52.0, 208.0), 4, uSeed, fp) + rag;
    float core = h3dSstep(thB, thB + 0.05, wb) * gL;
    float haloW = max(0.0, h3dSstep(thB - 0.026, thB + 0.004, wb) - core) * gL;
    float fill = h3dSstep(0.64, 0.78, h3dFbmLod(vec2(st.x * 9.0 + 0.81, (vw + warpV) * 27.0 + 0.13), vec2(9.0, 27.0), 2, uSeed, fp)) * h3dSstep(0.5, 0.51, core);

    float fG1 = h3dFade2(vec2(140.0), fp);
    float g1 = mix(0.5, h3dVNoise(st * 140.0 + 0.17, vec2(140.0), uSeed), fG1);
    float fG2 = h3dFade2(vec2(46.0), fp);
    float g2 = mix(0.5, h3dVNoise(st * 46.0 + 0.61, vec2(46.0), uSeed), fG2);
    float fFb = h3dFade2(vec2(70.0, 420.0), fp);
    float fb = mix(0.5, h3dVNoise(st * vec2(70.0, 420.0), vec2(70.0, 420.0), uSeed), fFb) - 0.5;
    float mot = (0.965 + 0.075 * ptch + 0.05 * (warp - 0.5)) * (0.97 + 0.05 * g2) * (0.99 + 0.02 * g1) * (1.0 + 0.04 * fb);

    float wt = core * fill;
    float dk = core * (1.0 - fill);
    vec3 c = mix(uC1, uC2, tL) * mot * (1.0 - seam * 0.30);
    c += (uC2 * 1.02 - c) * (haloW * 0.20);
    c += (uC2 * 1.04 - c) * (wt * 0.80);
    c += (uC1 * 0.14 * vec3(1.25, 1.0, 0.8) - c) * (dk * 0.82);
    col = c;
    rough = 0.44 + g1 * 0.10 + g2 * 0.06 + (dk + haloW) * 0.26 - wt * 0.10 + (tA - 0.5) * 0.07;
    h = lam * 0.26 + (tA - 0.5) * 0.05 + g1 * 0.04 + fb * 0.03 - dk * 1.0 - haloW * 0.05;
  }
`;

/** 大理石（legacy k=5）：正弦族的等值线当纹路，主脉 + 45° 副脉 + 低频金色絮状矿脉 */
const MARBLE = /* glsl */ `
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float t = h3dFbmLod(st * 3.0, vec2(3.0), 6, uSeed, fp);
    float fV = h3dFade2(vec2(2.0, 1.0), fp);
    float v1 = abs(sin((st.x * 2.0 + st.y) * 6.2831853 + t * 9.0));
    float vein = (1.0 - h3dSstep(0.0, 0.07, v1)) * fV;

    float t2 = h3dFbmLod(st * 5.0 + 0.7, vec2(5.0), 4, uSeed, fp);
    float v2 = abs(sin((st.x * 3.0 - st.y * 2.0) * 6.2831853 + t2 * 8.0));
    float fV2 = h3dFade2(vec2(3.0, 2.0), fp);
    float vein2 = (1.0 - h3dSstep(0.0, 0.035, v2)) * 0.7 * fV2;

    float k = 0.96 + 0.06 * h3dFbmLod(st * 7.0, vec2(7.0), 3, uSeed, fp);
    float m1 = min(1.0, vein * 0.75 + vein2 * 0.45);
    float m2 = vein * 0.3 * h3dSstep(0.45, 0.7, t);
    vec3 c = uC0 * k + (uC1 - uC0 * k) * m1;
    col = c + (uC2 - c) * m2;
    rough = 0.12 + vein * 0.06;
    h = -vein * 0.04;
  }
`;

/** 板岩（legacy k=6）：纵向拉长的 fbm 当劈裂面，ridge 把中值提亮成棱 */
const SLATE = /* glsl */ `
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float s = h3dFbmLod(st * vec2(3.0, 9.0), vec2(3.0, 9.0), 7, uSeed, fp);
    float ridge = 1.0 - abs(s - 0.5) * 2.0;
    float fN = h3dFade2(vec2(90.0), fp);
    float n = mix(0.5, h3dVNoise(st * 90.0, vec2(90.0), uSeed), fN);
    float m = ridge * 0.45 + n * 0.25;
    vec3 c = uC0 + (uC1 - uC0) * m;
    col = c;
    rough = 0.72 - ridge * 0.1;
    h = (s - 0.5) * 0.8 * h3dFade(9.0, fp);
  }
`;

/** 亚麻 / 灰羊毛（legacy k=7）：经纬正弦脊线 + 交替压着 */
const LINEN = /* glsl */ `
  /* uP = [每块纱线数]。用 sin(πf) 当纱线截面（格边界连续），
     mod(i.x+i.y,2) 决定这一格是经压纬还是纬压经。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float N = max(2.0, uP.x);
    float lod = h3dFade2(vec2(N), fp);

    vec2 q = st * N;
    vec2 iq = floor(q);
    vec2 fq = q - iq;
    float fS = h3dFade2(vec2(8.0, N), fp);
    float slX = mix(0.5, h3dVNoise(vec2(st.x * 8.0, q.y), vec2(8.0, N), uSeed), fS);
    float slY = mix(0.5, h3dVNoise(vec2(q.x, st.y * 8.0), vec2(N, 8.0), uSeed), fS);
    float over = mod(iq.x + iq.y, 2.0);

    float th = over >= 0.5
      ? sin(fq.x * 3.14159265) * (0.75 + 0.5 * slY)
      : sin(fq.y * 3.14159265) * (0.75 + 0.5 * slX);
    float t = clamp(th * 0.6 + (over >= 0.5 ? slY : slX) * 0.4, 0.0, 1.0);
    t = mix(0.5, t, lod);

    float w = 0.96 + 0.08 * h3dFbmLod(st * 3.0, vec2(3.0), 3, uSeed, fp);
    vec3 c = mix(uC1, uC2, t);
    col = (c + (uC0 - c) * 0.45) * w;
    rough = 0.9;
    h = (th - 0.5) * lod;
  }
`;

/** 圈绒（legacy k=8）：两层错开的 Worley 圆顶 + 外面一环 */
const BOUCLE = /* glsl */ `
  /* uP = [每块圈数, 圈高, 基准粗糙, 覆盖] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float n = max(2.0, uP.x);
    float lod = h3dFadeW(vec2(n), fp);

    float fa, f2a, wa; vec2 ca;
    float fb, f2b, wb; vec2 cb;
    h3dWorley(st * n, vec2(n), uSeed, fa, f2a, wa, ca);
    h3dWorley(st * n + vec2(0.5, 0.31), vec2(n), uSeed + 7.0, fb, f2b, wb, cb);
    float la = 1.0 - h3dSstep(0.0, 0.60, fa);
    float lb = 1.0 - h3dSstep(0.0, 0.55, fb);
    float ring = h3dSstep(0.12, 0.22, fa) * (1.0 - h3dSstep(0.28, 0.42, fa));
    float loop = max(max(la * 0.75, lb * 0.7), ring * 0.9);

    loop = mix(0.42, loop, lod);
    float kk = mix(1.0, 0.95 + 0.10 * wa, lod * uP.w);
    vec3 c = mix(uC1, uC2, loop);
    col = (c + (uC0 - c) * 0.5) * kk;
    rough = clamp(uP.z, 0.02, 1.0);
    h = (loop - 0.42) * uP.y * lod;
  }
`;

/** 丝绒（legacy k=9）：低频团块 + 极细绒毛，靠 sheen 出效果 */
const VELVET = /* glsl */ `
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float cr = h3dFbmLod(st * vec2(3.0, 4.0), vec2(3.0, 4.0), 6, uSeed, fp);
    float fF = h3dFade2(vec2(300.0), fp);
    float fine = mix(0.5, h3dVNoise(st * 300.0, vec2(300.0), uSeed), fF);
    float t = 0.5 + 0.5 * cr;
    float k = 0.97 + 0.06 * fine;
    col = mix(uC1, uC0, t) * k;
    rough = 0.6;
    h = (cr - 0.5) * 0.3 * h3dFade(4.0, fp) + (fine - 0.5) * 0.08 * fF;
  }
`;

/** 皮革（legacy k=10）：Worley 的 f2-f1 差值勾细胞裂纹 */
const LEATHER = /* glsl */ `
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float fW = h3dFadeW(vec2(26.0), fp);
    float f1, f2, wr; vec2 cv;
    h3dWorley(st * 26.0, vec2(26.0), uSeed, f1, f2, wr, cv);
    float crease = (1.0 - h3dSstep(0.0, 0.09, f2 - f1)) * fW;
    float pat = h3dFbmLod(st * 4.0, vec2(4.0), 5, uSeed, fp);
    vec3 c = uC0 + (uC2 - uC0) * pat * 0.45;
    col = c + (uC1 - c) * crease * 0.55;
    rough = 0.46 + crease * 0.14 - pat * 0.08;
    h = -crease * 0.7 + (1.0 - wr) * 0.15 * fW;
  }
`;

/** 针织（legacy k=11）：两个旋转 30° 的椭圆针脚 + 罗纹横条 */
const KNIT = /* glsl */ `
  /* uP = [x 向针数, y 向针数] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float px = max(2.0, uP.x);
    float py = max(2.0, uP.y);
    float lod = h3dFade2(vec2(px, py), fp);

    vec2 q = st * vec2(px, py);
    vec2 iq = floor(q);
    vec2 fq = q - iq - vec2(0.27, 0.55);
    vec2 a = vec2(0.866 * fq.x - 0.5 * fq.y, 0.5 * fq.x + 0.866 * fq.y);
    vec2 b = vec2(0.866 * (fq.x - 0.46) + 0.5 * fq.y, -0.5 * (fq.x - 0.46) + 0.866 * fq.y);
    float la = 1.0 - h3dSstep(0.45, 1.0, length(a * vec2(3.3, 1.3)));
    float lb = 1.0 - h3dSstep(0.45, 1.0, length(b * vec2(3.3, 1.3)));

    float fRib = h3dFade2(vec2(46.0), fp);
    float rib = mix(0.86, 0.86 + 0.14 * sin((la > lb ? a.y : b.y) * 46.0), fRib);
    float hh = max(la, lb) * rib;
    float t = mix(0.5, hh, lod);

    float ran = h3dHash(vec2(mod(iq.x, px), mod(iq.y, py)), uSeed);
    float k = mix(1.0, 0.93 + 0.14 * ran, lod);
    vec3 c = mix(uC1, uC2, t);
    col = (c + (uC0 - c) * 0.4) * k;
    rough = 0.97;
    h = (hh - 0.5) * lod;
  }
`;

/** 毛毡（legacy k=12）：没有结构，粗细两层噪声压出来的绒 */
const FELT = /* glsl */ `
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float n1 = h3dFbmLod(st * 12.0, vec2(12.0), 6, uSeed, fp);
    float fN = h3dFade2(vec2(420.0), fp);
    float n2 = mix(0.5, h3dVNoise(st * 420.0, vec2(420.0), uSeed), fN);
    float t = 0.55 + 0.45 * n1;
    float k = 0.95 + 0.1 * n2;
    col = mix(uC1, uC0, t) * k;
    rough = 1.0;
    h = (n1 - 0.5) * 0.3 * h3dFade(12.0, fp) + (n2 - 0.5) * 0.15 * fN;
  }
`;

/** 短绒地毯（legacy k=13）：每格心一簇绒头 + 疏密 + 纤维 */
const SHORTPILE = /* glsl */ `
  /* uP = [每块绒簇数, 疏密频率, 纤维频率, 基准粗糙] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float n = max(2.0, uP.x);
    float lodT = h3dFadeW(vec2(n), fp);

    float f1, f2, wr; vec2 cv;
    h3dWorley(st * n, vec2(n), uSeed, f1, f2, wr, cv);
    float tuft = 1.0 - h3dSstep(0.10, 0.86, f1);
    float clump = h3dFbmLod(st * uP.y, vec2(uP.y), 3, uSeed, fp);
    float fFib = h3dFade2(vec2(uP.z), fp);
    float fibre = mix(0.5, h3dVNoise(st * uP.z, vec2(uP.z), uSeed), fFib);

    float t = mix(0.45, tuft * 0.5 + clump * 0.32 + fibre * 0.18, lodT);
    float kk = mix(1.0, 0.96 + 0.08 * wr, lodT);
    vec3 c = mix(uC1, uC2, clamp(t, 0.0, 1.0));
    col = (c + (uC0 - c) * 0.42) * kk;
    rough = clamp(uP.w - fibre * 0.05, 0.02, 1.0);
    h = (mix(0.45, tuft, lodT) - 0.45) * 0.6
      + (clump - 0.5) * 0.15 * h3dFade(uP.y, fp)
      + (fibre - 0.5) * 0.12 * fFib;
  }
`;

/** 石灰洗 / 陶土（legacy k=14）：两个斜向矩阵把噪声拉成流挂斑 */
const LIMEWASH = /* glsl */ `
  /* uP = [斑驳强度, 颗粒强度, 底色调回比例, 基准粗糙]
     频率保持原值：这一层是 1.1m 尺度的柔和流挂，抬频率就变成墙纸刷痕。 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    vec2 fp = fwidth(st);
    float big = h3dFbmLod(st * 2.0, vec2(2.0), 6, uSeed, fp);
    float wx = st.x + (h3dFbmLod(st * 3.0 + 0.1, vec2(3.0), 3, uSeed, fp) - 0.5) * 0.2;
    float wy = st.y + (h3dFbmLod(st * 3.0 + 0.6, vec2(3.0), 3, uSeed, fp) - 0.5) * 0.2;
    float s1 = h3dFbmLod(vec2(6.0 * wx + 2.0 * wy, -4.0 * wx + 12.0 * wy), vec2(2.0, 4.0), 6, uSeed, fp);
    float s2 = h3dFbmLod(vec2(-3.0 * wx + 6.0 * wy, 8.0 * wx + 4.0 * wy), vec2(3.0, 4.0), 5, uSeed, fp);

    float k = h3dSstep(0.25, 0.75, big * 0.5 + s1 * 0.3 + s2 * 0.2) * uP.x;
    vec3 c = mix(uC1, uC2, k);
    col = c + (uC0 - c) * uP.z;
    rough = uP.w * (1.0 - (s1 - 0.5) * 0.06);

    float grain = h3dFbmLod(st * 90.0, vec2(90.0), 2, uSeed, fp);
    col *= 1.0 + (grain - 0.5) * 0.05 * uP.y;
    h = (s1 - 0.5) * 0.3 * h3dFade(2.0, fp) + (big - 0.5) * 0.15 * h3dFade(2.0, fp)
      + (grain - 0.5) * 0.03 * h3dFade(90.0, fp);
  }
`;

/** 玻璃：表面平整，靠 inject 里的菲涅耳段出效果（legacy 没有，库既有能力） */
const GLASS = /* glsl */ `
  /* uP = [反射强度, 磨砂, 边缘青绿, 正面不透] */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h) {
    col = uC0;
    rough = clamp(uP.y, 0.02, 1.0);
    h = 0.0;
  }
`;

KERNELS.wood = { glsl: WOOD, bump: 0.020 };
KERNELS.flat = { glsl: FLAT, bump: 0.006 };
KERNELS.concrete = { glsl: CONCRETE, bump: 0.014 };
KERNELS.terrazzo = { glsl: TERRAZZO, bump: 0.004 };
KERNELS.travertine = { glsl: TRAVERTINE, bump: 0.020 };
KERNELS.marble = { glsl: MARBLE, bump: 0.003 };
KERNELS.slate = { glsl: SLATE, bump: 0.020 };
KERNELS.linen = { glsl: LINEN, bump: 0.012 };
KERNELS.boucle = { glsl: BOUCLE, bump: 0.010 };
KERNELS.velvet = { glsl: VELVET, bump: 0.004 };
KERNELS.leather = { glsl: LEATHER, bump: 0.008 };
KERNELS.knit = { glsl: KNIT, bump: 0.014 };
KERNELS.felt = { glsl: FELT, bump: 0.006 };
KERNELS.shortpile = { glsl: SHORTPILE, bump: 0.008 };
KERNELS.limewash = { glsl: LIMEWASH, bump: 0.004 };
KERNELS.glass = { glsl: GLASS, bump: 0 };

/* ─────────────────────────── 材质目录 ───────────────────────────
 * 一个条目 = 一种"料"：内核 + 出厂配色 + 一块料多大 + 缺省物理属性。
 * legacy 的 `seed = id * 13 + 3`、`size`、`cc`/`sheen` 全部照搬，
 * 于是同一块料在库里和在参考场景里纹路位置一致。
 */

const WOOD_LABELS = ['年轮数', '扭曲', '导管孔', '基准粗糙'];
const WOOD_RANGES: [number, number, number][] = [[2, 40, 0.5], [0, 2, 0.01], [0, 1, 0.01], [0, 1, 0.01]];
const FLAT_LABELS = ['基准粗糙', '颗粒强度'];
const FLAT_RANGES: [number, number, number][] = [[0, 1, 0.01], [0, 1, 0.01]];

export const BASES: Record<string, BaseDef> = {
  /* ── 木（legacy WOODS，内核 k=1）── */
  oak: {
    roughness: 0.46,
    category: 'wood', kernel: 'wood', size: [1.6, 0.4],
    params: [14, 0.9, 0.12, 0.46], seed: 1 * 13 + 3,
    colors: ['#c99a62', '#93612e', '#6a431f'], bump: 0.020,
    labels: WOOD_LABELS, ranges: WOOD_RANGES, clearcoat: 0.30,
  },
  whiteoak: {
    roughness: 0.5,
    category: 'wood', kernel: 'wood', size: [1.6, 0.4],
    params: [16, 0.8, 0.10, 0.50], seed: 2 * 13 + 3,
    colors: ['#dcc7a4', '#b99a70', '#9b7b55'], bump: 0.020,
    labels: WOOD_LABELS, ranges: WOOD_RANGES, clearcoat: 0.22,
  },
  walnut: {
    roughness: 0.4,
    category: 'wood', kernel: 'wood', size: [1.6, 0.4],
    params: [12, 1.1, 0.14, 0.40], seed: 3 * 13 + 3,
    colors: ['#7c5238', '#4c2e1d', '#2e1b10'], bump: 0.020,
    labels: WOOD_LABELS, ranges: WOOD_RANGES, clearcoat: 0.35,
  },
  smoked: {
    roughness: 0.44,
    category: 'wood', kernel: 'wood', size: [1.6, 0.4],
    params: [14, 0.9, 0.12, 0.44], seed: 4 * 13 + 3,
    colors: ['#57412f', '#33251a', '#1c140e'], bump: 0.020,
    labels: WOOD_LABELS, ranges: WOOD_RANGES, clearcoat: 0.32,
  },
  ash: {
    roughness: 0.5,
    category: 'wood', kernel: 'wood', size: [1.6, 0.4],
    params: [18, 0.7, 0.18, 0.50], seed: 5 * 13 + 3,
    colors: ['#35302c', '#1d1a18', '#4a433c'], bump: 0.020,
    labels: WOOD_LABELS, ranges: WOOD_RANGES, clearcoat: 0.20,
  },
  /* 深色木器：legacy 里是纯色（柜子侧板、抽屉内衬这类小面积用不上木纹） */
  darkwood: {
    roughness: 0.55,
    category: 'wood', kernel: 'flat', size: [1, 1],
    params: [0.55, 0.20], seed: 6 * 13 + 3,
    colors: ['#6b4a30'], bump: 0.006,
    labels: FLAT_LABELS, ranges: FLAT_RANGES,
  },

  /* ── 石（legacy STONES，内核 k=2..6；石料没有专属参数）── */
  concrete: {
    roughness: 0.8,
    category: 'stone', kernel: 'concrete', size: [1.4, 1.4],
    params: [], seed: 5 * 13 + 3, colors: ['#a8a6a1', '#8a8883', '#bdbbb5'],
    bump: KERNELS.concrete!.bump, labels: [], ranges: [],
  },
  terrazzo: {
    roughness: 0.22,
    category: 'stone', kernel: 'terrazzo', size: [0.8, 0.8],
    params: [], seed: 6 * 13 + 3,
    colors: ['#e6dfd3', '#8f8a84', '#c26a48', '#3c3a37'],
    bump: KERNELS.terrazzo!.bump, labels: [], ranges: [], clearcoat: 0.55,
  },
  travertine: {
    roughness: 0.44,
    category: 'stone', kernel: 'travertine', size: [1.2, 1.2],
    params: [], seed: 7 * 13 + 3, colors: ['#d9c6a6', '#b39c78', '#e7d8bd'],
    bump: KERNELS.travertine!.bump, labels: [], ranges: [], clearcoat: 0.08,
  },
  marble: {
    roughness: 0.12,
    category: 'stone', kernel: 'marble', size: [1.6, 1.6],
    params: [], seed: 8 * 13 + 3, colors: ['#eeebe6', '#948f89', '#b8975e'],
    bump: KERNELS.marble!.bump, labels: [], ranges: [], clearcoat: 0.85,
  },
  slate: {
    roughness: 0.72,
    category: 'stone', kernel: 'slate', size: [0.9, 0.9],
    params: [], seed: 9 * 13 + 3, colors: ['#3b3f46', '#5b616b'],
    bump: KERNELS.slate!.bump, labels: [], ranges: [], clearcoat: 0.05,
  },

  /* ── 金属（legacy 窗框：纯色 + metalness .9）── */
  metal: {
    roughness: 0.35,
    category: 'metal', kernel: 'flat', size: [1, 1],
    params: [0.35, 0.10], seed: 10 * 13 + 3, colors: ['#2b2f38'],
    bump: 0.002, labels: FLAT_LABELS, ranges: FLAT_RANGES, metalness: 0.9,
  },

  /* ── 织物（legacy FABRICS，内核 k=7..13）── */
  linen: {
    roughness: 0.9,
    category: 'fabric', kernel: 'linen', size: [0.16, 0.16],
    params: [90], seed: 10 * 13 + 3, colors: ['#dcd3c3', '#b9ad98', '#ece5d8'],
    bump: KERNELS.linen!.bump, labels: ['每块纱线数'], ranges: [[4, 200, 1]],
    sheen: 0.2,
  },
  wool: {
    roughness: 0.9,
    category: 'fabric', kernel: 'linen', size: [0.2, 0.2],
    params: [70], seed: 12 * 13 + 3, colors: ['#9c9fa4', '#7a7d82', '#b6b9bd'],
    bump: KERNELS.linen!.bump, labels: ['每块纱线数'], ranges: [[4, 200, 1]],
    sheen: 0.15,
  },
  boucle: {
    roughness: 0.95,
    category: 'fabric', kernel: 'boucle', size: [0.2, 0.2],
    params: [34, 1.0, 0.95, 1.0], seed: 11 * 13 + 3,
    colors: ['#ede7dc', '#c9bfae', '#fbf8f1'],
    bump: KERNELS.boucle!.bump, labels: ['每米圈数', '圈高', '基准粗糙', '覆盖'],
    ranges: [[4, 80, 1], [0, 1.5, 0.01], [0, 1, 0.01], [0, 1, 0.01]], sheen: 0.25,
  },
  rust: {
    roughness: 0.95,
    category: 'fabric', kernel: 'boucle', size: [0.22, 0.22],
    params: [34, 1.0, 0.95, 1.0], seed: 16 * 13 + 3,
    colors: ['#b5613d', '#8a4226', '#cd7a55'],
    bump: KERNELS.boucle!.bump, labels: ['每米圈数', '圈高', '基准粗糙', '覆盖'],
    ranges: [[4, 80, 1], [0, 1.5, 0.01], [0, 1, 0.01], [0, 1, 0.01]], sheen: 0.2,
  },
  knit: {
    roughness: 0.97,
    category: 'fabric', kernel: 'knit', size: [0.5, 0.5],
    params: [9, 13], seed: 13 * 13 + 3, colors: ['#d9ccb5', '#b3a488', '#ece2cf'],
    bump: KERNELS.knit!.bump, labels: ['x 向针数', 'y 向针数'], ranges: [[2, 40, 1], [2, 40, 1]],
    sheen: 0.1,
  },
  velvet: {
    roughness: 0.6,
    category: 'fabric', kernel: 'velvet', size: [0.6, 0.6],
    params: [], seed: 14 * 13 + 3, colors: ['#223257', '#141d36'],
    bump: KERNELS.velvet!.bump, labels: [], ranges: [],
    sheen: 1, sheenColor: '#7f93c9',
  },
  ochre: {
    roughness: 0.6,
    category: 'fabric', kernel: 'velvet', size: [0.6, 0.6],
    params: [], seed: 15 * 13 + 3, colors: ['#c48d2f', '#8f5f14'],
    bump: KERNELS.velvet!.bump, labels: [], ranges: [],
    sheen: 1, sheenColor: '#ffd58a',
  },
  leather: {
    roughness: 0.46,
    category: 'fabric', kernel: 'leather', size: [0.35, 0.35],
    params: [], seed: 17 * 13 + 3, colors: ['#9a5a31', '#5e3219', '#b8743f'],
    bump: KERNELS.leather!.bump, labels: [], ranges: [], sheen: 0.1, clearcoat: 0.35,
  },
  felt: {
    roughness: 1.0,
    category: 'fabric', kernel: 'felt', size: [0.4, 0.4],
    params: [], seed: 18 * 13 + 3, colors: ['#3c3e43', '#2a2c30'],
    bump: KERNELS.felt!.bump, labels: [], ranges: [], sheen: 0.1,
  },
  /* 地毯：legacy 的 repeat 是 [4.6,3.2] 对 4.6×3.2 的毯面 → 一格 1m */
  rug: {
    roughness: 0.97,
    category: 'fabric', kernel: 'shortpile', size: [1, 1],
    params: [96, 14, 460, 0.97], seed: 21 * 13 + 3,
    colors: ['#b9ab96', '#93856f', '#d8cdb9'],
    bump: KERNELS.shortpile!.bump,
    labels: ['每米簇数', '团簇频率', '纤维频率', '基准粗糙'],
    ranges: [[8, 200, 1], [2, 60, 1], [40, 900, 10], [0, 1, 0.01]], sheen: 0.18,
  },

  /* ── 涂料（legacy OWN：平涂墙 + 石灰洗 / 陶土）── */
  /* 平涂墙：legacy 用 canvas 画的"接近纯色 + 极轻颗粒"。这里用 flat 内核，
     真正的墙面颗粒交给世界空间细节层（bump），与 legacy 的做法一致。 */
  paint: {
    roughness: 0.92,
    category: 'paint', kernel: 'flat', size: [1.4, 1.4],
    params: [0.92, 0.35], seed: 19 * 13 + 3, colors: ['#cbb79a'],
    bump: 0.004, labels: FLAT_LABELS, ranges: FLAT_RANGES,
  },
  chalk: {
    roughness: 0.92,
    category: 'paint', kernel: 'flat', size: [1.4, 1.4],
    params: [0.92, 0.30], seed: 20 * 13 + 3, colors: ['#ebe6dd'],
    bump: 0.004, labels: FLAT_LABELS, ranges: FLAT_RANGES,
  },
  limewash: {
    roughness: 0.93,
    category: 'paint', kernel: 'limewash', size: [2.6, 2.6],
    params: [1.0, 1.0, 0.30, 0.93], seed: 22 * 13 + 3,
    colors: ['#d4bf9e', '#bfa681', '#e3d2b6'], bump: 0.004,
    labels: ['斑驳强度', '刷痕颗粒', '暗部占比', '基准粗糙'],
    ranges: [[0, 2, 0.01], [0, 2, 0.01], [0, 1, 0.01], [0, 1, 0.01]],
  },
  clay: {
    roughness: 0.93,
    category: 'paint', kernel: 'limewash', size: [2.6, 2.6],
    params: [1.0, 1.0, 0.30, 0.93], seed: 23 * 13 + 3,
    colors: ['#b97a5a', '#9e6245', '#c98d6d'], bump: 0.004,
    labels: ['斑驳强度', '刷痕颗粒', '暗部占比', '基准粗糙'],
    ranges: [[0, 2, 0.01], [0, 2, 0.01], [0, 1, 0.01], [0, 1, 0.01]],
  },
  /* 兼容旧名字：早期 IR 里 plaster 就是石灰洗结构（参考场景的墙面在用它） */
  plaster: {
    roughness: 0.94,
    category: 'paint', kernel: 'limewash', size: [2.6, 2.6],
    params: [1.0, 1.0, 0.30, 0.94], seed: 24 * 13 + 3,
    colors: ['#d8d2c8', '#c4beb3', '#e6e0d6'], bump: 0.004,
    labels: ['斑驳强度', '刷痕颗粒', '暗部占比', '基准粗糙'],
    ranges: [[0, 2, 0.01], [0, 2, 0.01], [0, 1, 0.01], [0, 1, 0.01]],
  },

  /* ── 透明（玻璃：库既有能力，legacy 没有）── */
  glass: {
    roughness: 0.05,
    category: 'transparent', kernel: 'glass', size: [1, 1],
    params: [1.0, 0.05, 0.35, 0.12], seed: 0, colors: ['#eef7f4', '#8fb6ab', '#ffffff'],
    bump: 0, labels: ['反射强度', '磨砂', '边缘青绿', '正面不透'],
    ranges: [[0, 2, 0.01], [0, 1, 0.01], [0, 1, 0.01], [0, 0.6, 0.01]],
  },

  /* ── 兜底：没有专属结构，只有颗粒（调用者自己给贴图/纯色时用）── */
  generic: {
    roughness: 0.85,
    category: 'generic', kernel: 'flat', size: [1, 1],
    params: [0.85, 0.12], seed: 0, colors: ['#ffffff'],
    bump: 0.006, labels: FLAT_LABELS, ranges: FLAT_RANGES,
  },
};

/**
 * 兼容别名：只保留**旧 IR 里已经在用的**那三个名字。
 * 参考场景自己的材质 id（plasterWarm / navy / cognac…）不进库 ——
 * 那是示例的素材命名，不是本库的公开面。
 */
export const BASE_ALIASES: Record<string, string> = {
  /* 旧 IR 里织物类叫 fabric（圈绒），短绒叫 shortpile，玻璃叫 pane */
  fabric: 'boucle',
  shortpile: 'rug',
  pane: 'glass',
};

export function resolveBase(name: string): BaseDef | null {
  const key = BASE_ALIASES[name] ?? name;
  return BASES[key] ?? null;
}

/** 这个基底的 GLSL 内核 */
export function kernelOf(def: BaseDef): { glsl: string; bump: number } {
  return KERNELS[def.kernel] ?? KERNELS.flat!;
}

/* ─────────────────── 整体凹凸（世界空间噪声层）预设 ─────────────────── */

/**
 * 一层世界空间的噪声微起伏。三件东西决定它像什么：
 *   · `scale`  每米几个噪声周期（越大越细）；
 *   · `amount` 强度（0 = 没有这一层）；
 *   · `aspect` 各轴压缩比 —— 木纹沿板长拉成丝就是 [0.2, 1, 1]。
 *
 * 为什么按**类别**给而不是每个基底一份：这一层回答的是"这种料的表面糙不糙"，
 * 同一类里（橡木/胡桃/水磨石/大理石）没有值得区分的差别；每个基底再调一遍
 * 只会让参数面多出二十个没人调的旋钮。真要改，调用者用 IR 的 `bump` 覆盖。
 */
export interface DetailPreset {
  /** 每米多少个噪声周期 */
  scale: number;
  /** 强度基准（1 = 那一套的出厂强度，调用者的 unevennessAmount 乘在它上面） */
  amount: number;
  /** 各向异性：木纹沿板长方向拉成丝，不是圆斑 */
  aspect: [number, number, number];
}

/** 通用一套：砂粒级的等向噪声，石 / 金属 / 涂料共用（石料整体起伏的子集） */
const GENERIC_DETAIL: DetailPreset = { scale: 24, amount: 0.12, aspect: [1, 1, 1] };

/** 木跟着 legacy 的 WOOD_PATCH：30 周期/米、强度 .16、沿 x 压到 0.2（拉长成丝）。
 *  这不是"更细的砂"，是**方向性**的：等向噪声铺在木头上像一层灰。 */
const WOOD_DETAIL: DetailPreset = { scale: 30, amount: 0.16, aspect: [0.2, 1, 1] };

/**
 * 这一类基底缺省的整体凹凸；`null` = **没有这一层**。
 *
 * · 织物**没有**：绒圈 / 经纬 / 短绒的起伏已经由基底内核给足了（它本身就是
 *   高频结构），再叠一层世界空间噪声只会在布面上糊出一层"脏"，而且织物的
 *   凹凸本来就该跟着布纹走，不该跟着世界坐标走。参数面里也不再出现这一组。
 * · 透明没有：玻璃要么光要么磨砂（磨砂走 roughness），不该有颗粒。
 * · `generic` 没有：它不注入任何 shader（见文件头），给了也是死参数。
 */
export function detailPreset(def: BaseDef | null): DetailPreset | null {
  if (!def) return null;
  switch (def.category) {
    case 'wood': return WOOD_DETAIL;
    case 'stone':
    case 'metal':
    case 'paint': return GENERIC_DETAIL;
    default: return null;
  }
}
