/**
 * 拼缝 / 纹样层（§8.8 的 `overlayTexture`）：板条 / 方砖 / 条纹 / 方格。
 *
 * 和基底分开的理由见 `IRPattern` 的注释。这里只强调四件跟"画得对不对"有关的事：
 *
 * 1. **缝宽按米算**。q 是米（`uv × uvMeters`），所以地板上一道 5.5mm 的缝，
 *    铺到茶几上还是 5.5mm。用 uv 0~1 的话同一套参数会在不同大小的面上变成不同的缝。
 * 2. **抗锯齿宽度必须用缝的 SDF 求导**（`fwidth(dC)`），不是 `fwidth(q)`。
 *    dC 是"到最近一条缝的距离"，它每像素变化多少正是过渡带该有多宽；
 *    拿 q 的导数只在缝正对 x/y 轴时对得上，斜缝会宽窄估错。
 * 3. **缝是"线"，采样不足时会碎成断续的点**。所以远处的覆盖率收敛到**面积比**
 *    （`seam × (1/len + 1/wid)`），不是 0 也不是 1。这是这层不产生摩尔纹的全部秘密，
 *    也是参考场景没有、我们必须加的一步（它是靠 mipmap 的白捡）。
 * 4. **每块色差、缝宽的抖动都要跟着 lod 一起淡**。它们都是高频，留着就是噪点。
 *
 * 四种 kind 共用一套数学，差别只在"哪些边有缝、色差怎么给"：
 *   plank   错缝板条：竖缝跟着行错开，横缝贯穿
 *   tile    方砖：齐缝
 *   stripe  条纹：只有横向缝（u 方向不分格）
 *   checker 方格：缝照旧，色差按棋盘正负交替
 */
import { Color, Vector2, Vector4 } from 'three';
import type { NormalizedPattern } from '../ir/normalize.js';

export const PATTERN_GLSL = /* glsl */ `
  uniform vec2 uPatCell;    // 一块料多少米 [沿 u, 沿 v]
  uniform vec4 uPatP;       // [规则错缝, 行随机相位, 缝宽(米), 缝深]
  uniform float uPatTint;   // 每块色差幅度
  uniform vec3 uPatColor;   // 缝色
  uniform float uPatAmt;    // 整体强度（0 = 不拼；来自 overlayStrength / 100）
  uniform float uPatKind;   // 0 plank / 1 tile / 2 stripe / 3 checker

  /* cover ：缝口的覆盖率   → 用缝色替换多少
     halo  ：缝外围的软暗带 → 只给 10% 权重，倒角不该被染成实心色
     height：缝的深度（**米**）→ 直接进法线
     tint  ：这一块的亮度乘数
     q     ：米 */
  void h3dPattern(vec2 q, out float cover, out float halo, out float height, out float tint) {
    float len = max(uPatCell.x, 1e-3);
    float wid = max(uPatCell.y, 1e-3);
    float seam = max(uPatP.z, 1e-4);
    vec2 fq = fwidth(q);

    /* 一个像素跨了几块料 → 0 表示还能分辨缝，1 表示整块料都装进一个像素了 */
    float lod = 1.0 - smoothstep(0.12, 0.45, max(fq.x / len, fq.y / wid));

    float ry = floor(q.y / wid);
    float fv = q.y / wid - ry;
    float cx = floor(q.x / len);
    float fu = q.x / len - cx;
    /* 错缝只对板条有意义：整排沿板长方向平移，竖缝自然错开，横缝始终贯穿。
       相位超过一个板长就和 0 等价，所以直接有界。 */
    if (uPatKind < 1.5) {
      float off = (h3dHash(vec2(ry, 3.71), 5.0) * uPatP.y + ry * uPatP.x) * len;
      float x = q.x + off;
      cx = floor(x / len);
      fu = x / len - cx;
    }

    float dA = min(fu, 1.0 - fu) * len;      // 到最近一条竖缝（米）
    float dB = min(fv, 1.0 - fv) * wid;      // 到最近一条横缝（米）
    /* 条纹没有竖缝：把 dA 抬到无穷远，缝只在 v 方向出现 */
    if (uPatKind > 1.5 && uPatKind < 2.5) dA = 1e3;

    /* 先算"缝宽有几个像素"，再决定要不要给缝加宽窄起伏。
       缝只有一两个像素时，抖一下就会让像素中心一会儿落在缝里、一会儿落在
       板面，缝被切成一串虚线。参考场景没这一步（它不放大到这种掠射角）。 */
    float dC0 = max(min(dA, dB), 0.0);
    float fd = max(fwidth(dC0), 1e-6);
    /* 缝宽比一个像素还细时，再精确的 SDF 抗锯齿也只能让少数像素"抓到"缝，
       画出来是一条断续的点线。此时必须直接换成面积平均：整块板稍微暗 1~2%，
       而不是一条虚线。这一条才是根治，wob 的开关只是次要因素。 */
    float seamLod = smoothstep(1.0, 3.0, seam / fd);
    float wobAmt = seamLod * lod;
    float wob = 1.0 + (sin(q.x * 8.3 + q.y * 5.7) * 0.5 + sin(q.x * 17.1 - q.y * 11.9) * 0.22) * 0.07 * wobAmt;

    /* 几何用二次 smooth-min 把十字口磨圆。
       硬 min 的等值线在 45° 中线上拐硬弯，法线在那儿折一下，会长出一排"拉链"齿；
       而颜色仍用硬 min——暗线是"缝口"的形状，交汇处该是干净的 T 形直角。 */
    float k = seam * 0.65;
    float hm = clamp(0.5 + 0.5 * (dB - dA) / k, 0.0, 1.0);
    float dGeo = max(mix(dB, dA, hm) - k * hm * (1.0 - hm), 0.0) * wob;
    float dC = max(min(dA, dB), 0.0) * wob;

    /* fd 是上面按未抖动的 dC0 求出来的：用抖动后的 dC 求导会把 wob 的
       高频一起算进软边宽度，掠射角下软边忽宽忽窄，缝又变回虚线。 */
    /* 缝口：中间一条硬暗线，宽度跟缝宽走。1 - smoothstep 的软边在这里够用，
       因为宽度已经按像素导数归一化了。 */
    cover = clamp((seam * 0.42 - dC) / max(fd, seam * 0.16) + 0.5, 0.0, 1.0);
    halo = 1.0 - smoothstep(0.0, seam * 1.9, dC);

    /* 倒角：h(t) = 0.5 + 0.5·cos(πt)，两端斜率都是 0（缝底不鼓、外缘不折）。
       折线版的坡度是常数，缝一宽就成两条硬棱，像机加工削出来的角。
       坡宽跟着缝走（缝宽了倒角也得宽，否则 19mm 配 5mm 坡就是刀口），
       坡深封顶 —— 真实板边倒角只有一两毫米。 */
    float W = seam * 0.90 + 0.0025;
    float H = min(0.0016 + max(0.0, seam - 0.005) * 0.08, 0.0026) * smoothstep(0.0, 0.35, uPatP.w);
    float groove = 0.5 + 0.5 * cos(3.14159265 * clamp(dGeo / W, 0.0, 1.0));

    /* 每块板自己的深浅：地板是一块块拼的，不可能齐平。
       checker 用格子的奇偶取正负：同一格永远同一个方向，拼出来才是棋盘。 */
    float hsh = h3dHash(vec2(cx, ry), 7.0);
    if (uPatKind > 2.5) {
      hsh = mod(cx + ry, 2.0) < 0.5 ? 0.25 : 0.75;
    }
    tint = 1.0 + (hsh - 0.5) * 2.0 * uPatTint;

    /* ── 远了：全部收敛到"这一块料的平均值" ────────────────────────────
       缝 → 面积比；色差 → 1；倒角 → 0（板面是平的）。 */
    float area = clamp(seam * (1.0 / len + 1.0 / wid), 0.0, 0.6);
    float visible = seamLod * lod;
    cover = mix(area, cover, visible);
    halo = mix(area, halo, visible);
    tint = mix(1.0, tint, lod);

    height = -groove * H * visible * uPatAmt;
    cover *= uPatAmt;
    halo *= uPatAmt;
    tint = mix(1.0, tint, uPatAmt);
  }
`;

export interface PatternUniforms {
  uPatCell: { value: Vector2 };
  uPatP: { value: Vector4 };
  uPatTint: { value: number };
  uPatColor: { value: Color };
  uPatAmt: { value: number };
  uPatKind: { value: number };
}

const KIND_CODE: Record<NormalizedPattern['kind'], number> = {
  plank: 0, tile: 1, stripe: 2, checker: 3,
};

export function patternUniforms(p: NormalizedPattern | null, amount = 1): PatternUniforms | null {
  if (!p) return null;
  return {
    uPatCell: { value: new Vector2(p.cell[0], p.cell[1]) },
    uPatP: { value: new Vector4(p.offset, p.jitter, p.seam, p.depth) },
    uPatTint: { value: p.tint },
    uPatColor: { value: new Color(p.color) },
    uPatAmt: { value: amount },
    uPatKind: { value: KIND_CODE[p.kind] ?? 0 },
  };
}
