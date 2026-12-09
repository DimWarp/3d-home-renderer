/**
 * 拼缝 / 纹样层（§8.8 的 `overlayTexture`）：板条 / 方砖 / 条纹 / 方格。
 *
 * 和基底分开的理由见 `IRPattern` 的注释。这里只强调六件跟"画得对不对"有关的事：
 *
 * 1. **缝宽按米算**。q 是米（`uv × uvMeters`），所以地板上一道 5.5mm 的缝，
 *    铺到茶几上还是 5.5mm。用 uv 0~1 的话同一套参数会在不同大小的面上变成不同的缝。
 * 2. **抗锯齿宽度必须用缝的 SDF 求导**（`fwidth(dC)`），不是 `fwidth(q)`。
 *    dC 是"到最近一条缝的距离"，它每像素变化多少正是过渡带该有多宽；
 *    拿 q 的导数只在缝正对 x/y 轴时对得上，斜缝会宽窄估错。
 *    **但这个导数必须封底**（`max(fwidth(dC), seam/2)`）：dC 在缝上是 V 形尖角，
 *    它的导数在 2×2 quad 里忽大忽小，缝只有一两个像素宽时覆盖率会逐像素跳，
 *    画出来是一串"虚线点"（动起来就是闪）。过渡带至少和缝本身同量级才连续。
 * 3. **缝是"线"，但不做"面积平均"收敛**。缝只有一两个像素宽时唯一的依靠是
 *    fwidth 的软边（加上面的过渡带封底），远处它会自然摊平成一条发虚的带子。
 *    早期加过"亚像素 → 收敛到面积比（seam × (1/len + 1/wid)）"的一层，
 *    看着更"正确"，实际是这种点位抖动的主因：收敛与否是逐像素判的，
 *    过渡区里相邻像素一个走面积、一个还在画线，缝就成了一串明暗点。
 *    参考场景（legacy 的 patGrid）没有这一步，这也是它看着更干净的原因之一。
 * 4. **每块色差要跟着 lod 淡**。它是高频，留着就是噪点。
 * 5. **法线用解析梯度**（`gradQ`），不用 `dFdx(height)`。槽只有五六个像素宽，
 *    dFdx 的 2×2 差分在相邻 quad 之间行列不同，缝边会出一排 2px 周期的亮暗齿
 *    （"拉链"）；这个图案解析可导，直接求导就得到逐像素精确的坡度。
 *    代价是**高度公式和梯度公式必须同步改**，而且解析梯度不会随距离淡出，
 *    得自己按"缝有几个像素宽"收掉（见函数尾部的 gLod）。
 * 6. **姿态（整层旋转 90° / 每格姿态三选一）只动基底纹理**。
 *    缝是格边，镜像/转向之后仍然落在原处；能看出区别的是每块料内部的木纹/石纹。
 *    实现是给调用者返回一个"本格采样位移"（poseDq），由注入段加到基底的米制 uv 上，
 *    颜色 / 粗糙度 / 法线三张贴图共用同一个位移 —— 只挪颜色不挪法线，
 *    镜像过的板会出现"颜色朝左、光照朝右"。
 *
 * 四种 kind 共用一套数学，差别只在"哪些边有缝、色差怎么给"：
 *   plank   错缝板条：竖缝跟着行错开，横缝贯穿
 *   tile    方砖：齐缝
 *   stripe  条纹：只有横向缝（u 方向不分格）
 *   checker 方格：缝照旧，色差按棋盘正负交替
 */
import { Color, Vector2, Vector4 } from 'three';
import type { NormalizedPattern } from '../ir/normalize.js';

/**
 * 四种纹样的**出厂参数**：§8.8 只给调用者一个下拉 + 强度 + 三个姿态开关，
 * 缝宽/色差/缝色这些工艺量按下拉值取这里。
 *
 * 这张表必须只有一份：`normalize`（场景 JSON 的 `overlay`）与 `patch`
 * （运行时换纹样）都从这里取格子 —— 两边各抄一份的话，"选一次纹样"和
 * "保存后重新加载"会得到两种不同的缝，属于最难查的那种不一致。
 *
 * 姿态开关（对应 legacy 面板的「纹 · 旋转 90° / 随机镜像 / 随机转向」）：
 *   rotate  整层转 90°（板条换方向、条纹改竖条），只转纹样、不转基底；
 *   mirror  每格随机镜像（翻 x / 翻 y / 双轴），板条这种窄条也能用；
 *   rotate4 每格随机转 0/90/180/270，只对正方形格成立（尺寸守恒）。
 * 默认**全关**：它们是"打散平铺重复"的修饰，出厂状态应该是最朴素的那一种。
 */
export const OVERLAY_DEFAULT = {
  /* 地板板条：一块 **1.0×0.15m**（常见实木条规格），错缝；缝是棕黑（胶/灰）。
     tint（每块色差）比缝更"远距离可见"：5.5mm 的缝在 2m 外就成了一条发虚的细线，
     真正让人读出"这是一块块拼的"是每块深浅不同 —— 0.05 在常规视距下几乎读不出来，
     所以给到 0.12（±12% 的深浅差，真实板料本来就不齐平）。
     错缝默认「随机」（legacy 的 srand=1）：规则对半错在小面积上会明显重复。 */
  plank: {
    cell: [1, 0.15] as [number, number], seam: 0.0055, depth: 0.58, tint: 0.12,
    color: '#2a1a0e', stagger: 'random' as const, rows: 2, dist: 1,
    rotate: false, pose: 'none' as OverlayPose,
  },
  /* 方砖：30cm 见方太碎，取 60cm；缝宽 6mm 才在常规视距下读得出"砖"。同理给一点块间色差 */
  tile: {
    cell: [0.6, 0.6] as [number, number], seam: 0.006, depth: 0.55, tint: 0.1,
    color: '#4a453e', stagger: 'rows' as const, rows: 2, dist: 0,
    rotate: false, pose: 'none' as OverlayPose,
  },
  /* 条纹：横向色带（一张料 4m 宽、带高 16cm、实心 7cm） */
  stripe: {
    cell: [4, 0.16] as [number, number], seam: 0.07, depth: 0.1, tint: 0,
    color: '#6b5f4e', stagger: 'rows' as const, rows: 1, dist: 0,
    rotate: false, pose: 'none' as OverlayPose,
  },
  /* 人字拼（herringbone / 桧垣）：长宽**整数比**（默认 5:1，一块 60×12cm）。
     格子取「板长 × 板宽」；缝宽/色差/缝色与其它纹样同义。
     长宽比不是整数时映射会有缝/叠（数学上人字拼只能由整数比的矩形铺满），
     shader 里按四舍五入取整，所以两轴最好按整数倍给。 */
  herringbone: {
    /* tint 0：人字拼只要"干净的缝"，不要每块随机的深浅色块（用户 2026-12-04 拍板） */
    cell: [0.6, 0.12] as [number, number], seam: 0.002, depth: 0.4, tint: 0,
    color: '#2a1a0e', stagger: 'rows' as const, rows: 1, dist: 0,
    rotate: false, pose: 'none' as OverlayPose,
  },
  /* 方格：棋盘色差是主角，缝只做格边 */
  checker: {
    cell: [0.45, 0.45] as [number, number], seam: 0.008, depth: 0.22, tint: 0.22,
    color: '#3f3a33', stagger: 'rows' as const, rows: 1, dist: 0,
    rotate: false, pose: 'none' as OverlayPose,
  },
};

export type OverlayKind = keyof typeof OVERLAY_DEFAULT;

export const OVERLAY_KINDS: OverlayKind[] = ['plank', 'tile', 'stripe', 'checker', 'herringbone'];

/** 每格姿态（互斥）。'none' = 不做姿态处理 */
export const OVERLAY_POSES = ['none', 'mirror', 'rotate4', 'tileRotate', 'followRotate', 'followRotate90'] as const;
export type OverlayPose = (typeof OVERLAY_POSES)[number];
export const isOverlayPose = (v: unknown): v is OverlayPose =>
  typeof v === 'string' && (OVERLAY_POSES as readonly string[]).includes(v);

export const isOverlayKind = (v: unknown): v is OverlayKind =>
  typeof v === 'string' && (OVERLAY_KINDS as string[]).includes(v);

const clampNum = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * 纹样层的**逐项**调参（对应 legacy 面板里"纹 · xx"那一组滑杆）。
 *
 * 只有真的手调过的项才传 —— 没传的走出厂值。
 */
export interface OverlayTuning {
  /** 板长 / 砖边 / 方格边长（米） */
  length?: number;
  /** 板宽（米）；方砖/方格是正方形，不给就跟 length 一起变 */
  width?: number;
  /** 条纹的条带宽（米） */
  band?: number;
  /** 缝宽（米） */
  seam?: number;
  /** 缝深 0~1 */
  depth?: number;
  /** 每块色差 0~1 */
  tint?: number;
  /** 缝色 */
  color?: string | number;
  /** 错缝规则：'random' 每行独立相位 / 'rows' 每 rows 行循环错开 dist */
  stagger?: 'random' | 'rows';
  rows?: number;
  dist?: number;
  /** 整层旋转 90°（只转纹样，不转基底；原来「纹样缩放」的位置） */
  rotate?: boolean;
  /**
   * 每格姿态：**三选一（互斥）**，缺省 `'none'`。
   * - `'mirror'`    每格随机镜像（翻 x / 翻 y / 双轴）
   * - `'rotate4'`   每格随机转 0/90/180/270（只对正方形格有效）
   * - `'tileRotate'` 棋盘格隔一块转 90°（确定性，只对方砖、正方形格）
   * 三者同时只可能有一个：它们写的是"这一格是什么姿态"，不是三个独立开关。
   * - `'followRotate'` 跟随旋转：基底纹理沿"板/砖的长轴"走（拼条切开、相邻差 90°）
   * - `'followRotate90'` 跟随旋转 90°：同上再转 90°（纹理横跨拼条；有人喜欢这个手感）
   *   （人字拼专用：颜色、法线、整体凹凸一起转）。
   * 哪些值对哪些纹样可用由 `describe().overlayParams[种类]` 给（板条只有 mirror，
   * 人字拼只有 followRotate）。
   */
  pose?: OverlayPose;
}

/**
 * 下拉值 + 逐项覆盖 → 一条完整的纹样描述。
 *
 * 尺寸就是**米制绝对值**：`length/width/band` 直接写进 `cell`，不再乘什么倍率。
 * （曾经有一层 `overlayScale`：它只能整体放大格子，而"板长 1.9m"这种物理量
 *  本来就该直接给；两套并存时"改板长"和"拖缩放"会互相覆盖。已删除，固定 1.0。）
 */
export function overlayPattern(
  kind: OverlayKind, o: OverlayTuning = {},
): NormalizedPattern {
  const d = OVERLAY_DEFAULT[kind];
  /* 条纹只有"条带宽"一个尺寸（沿 v 的周期）；方砖/方格是正方形，给了边长两个轴一起走 */
  const square = kind === 'tile' || kind === 'checker';
  const baseLen = o.length ?? d.cell[0];
  const baseWid = kind === 'stripe'
    ? (o.band ?? o.width ?? d.cell[1])
    : (o.width ?? (square ? baseLen : d.cell[1]));
  const stagger = o.stagger ?? d.stagger;
  return {
    kind,
    cell: [baseLen, baseWid] as [number, number],
    offset: clampNum(o.dist ?? d.dist, 0, 1),
    /* 随机错缝取满幅（legacy 的 srand）：幅度 1 才等于"每行独立一个板长" */
    jitter: stagger === 'random' ? 1 : 0,
    rows: Math.max(1, Math.round(o.rows ?? d.rows)),
    seam: clampNum(o.seam ?? d.seam, 0.0005, 0.05),
    depth: clampNum(o.depth ?? d.depth, 0, 1),
    tint: clampNum(o.tint ?? d.tint, 0, 1),
    color: o.color ?? d.color,
    rotate: o.rotate ?? d.rotate,
    pose: o.pose ?? d.pose,
  };
}

export const PATTERN_GLSL = /* glsl */ `
  uniform vec2 uPatCell;    // 一块料多少米 [沿 u, 沿 v]
  uniform vec4 uPatP;       // [规则错缝累计距离, 随机错缝幅度, 缝宽(米), 缝深]
  uniform float uPatRows;   // 规则错缝的周期行数（每 N 行循环一次）
  uniform float uPatTint;   // 每块色差幅度
  uniform vec3 uPatColor;   // 缝色
  uniform float uPatAmt;    // 整体强度（0 = 不拼；来自 overlayStrength / 100）
  uniform float uPatKind;   // 0 plank / 1 tile / 2 stripe / 3 checker
  uniform float uPatRot;    // 1 = 整层转 90°（只转纹样，不转基底）
  /* 每格姿态（互斥）：0 无 / 1 随机镜像 / 2 随机转向 / 3 方砖棋盘格隔块转 90°。
     互斥是数据结构决定的，不是这里的 if 顺序 —— 三选一，同一时刻只有一个成立。 */
  uniform float uPatPose;

  /* 倒角坡宽相对"缝宽 + 2.5mm"的倍率。颜色线（cover/halo）按缝宽走、不吃这个数，
     所以调它只改色线两边的凹凸范围，中间那条暗线宽度不变。
     1.0 是标定时的样子（坡宽 ≈ 0.9 缝宽 + 2.5mm）；2/3 让坡更窄更陡 = 更锐利。
     注意坡窄了屏幕上占的像素更少，珠光锯齿的门槛（gLod）也会更早碰到。 */
  const float H3D_BEVEL = 0.6667;

  /* cover ：缝口的覆盖率   → 用缝色替换多少
     halo  ：缝外围的软暗带 → 只给 10% 权重，倒角不该被染成实心色
     gradQ ：高度对 q（米）的**解析梯度**（无量纲）→ 直接进法线，不用 dFdx
     tint  ：这一块的亮度乘数
     poseDq：这一格随机镜像/转向带来的"基底采样位移"（米，真实 q 空间）
     q     ：米 */
  /* poseAngle / poseCenter：只有"跟随旋转"会用到 —— 基底纹理要绕板心转一个角，
     颜色走 poseDq（位移形式），法线/整体凹凸靠这两个量在注入段做同一变换。
     没有旋转时 poseAngle = 0，注入段直接跳过（不引入分支代价）。
     poseFade：离板缝 3 像素内衰减到 0，**只**给整体凹凸那层"在缝边收手"用
     （颜色层不乘它，见下面两处的注释）。绕板心转
     意味着采样坐标在板边不连续，而那一层的法线吃 dFdx(噪声)——不连续处导数是
     尖峰，缝边会排出一串锯齿。收的是**这一层的输出**（不是采样位置：把 0.8m 的
     位移摊到几像素上，导数只会更大）。 */
  void h3dPattern(vec2 q, out float cover, out float halo, out vec2 gradQ,
                  out float tint, out vec2 poseDq,
                  out float poseAngle, out vec2 poseCenter, out float poseFade) {
    poseAngle = 0.0;
    poseCenter = vec2(0.0);
    poseFade = 1.0;
    /* 整层旋转 90°：换轴即可（legacy 的 uPatRot）。
       只换纹样的坐标 —— 基底的木纹仍按原来的方向采样，这是调用者勾这个框的语义：
       "把拼缝/板条转 90°"，不是"把整块料转过来"（后者是 §8.8 textureRotation）。
       梯度与姿态位移最后都要换回真实 q 空间，见函数尾部。 */
    vec2 qp = uPatRot > 0.5 ? q.yx : q;
    float len = max(uPatCell.x, 1e-3);
    float wid = max(uPatCell.y, 1e-3);
    float seam = max(uPatP.z, 1e-4);

    /* ── 人字拼（herringbone，kind=4）───────────────────────────────
       不是"格式塔"的人字（那种是平行四边形 / 鱼骨），是**长方形板的人字铺**：
       板长 L、板宽 W（L/W 取整数），板在 ±45° 两个方向交替，端头顶着侧边。

       做法：把 q 转 45°、除以板宽 → 得到"板宽为单位"的 p，再按行剪切
       （p.x -= floor(p.y)），于是人字铺在 p 空间变成规整的 A×1 矩形网格：
       左半格（x<A）是横板，右半格（x∈[A,2A)）是竖板，竖板用一次转置
       （x/y 互换）把局部坐标也归到 [0,A]×[0,1]。这是 zenn 那篇 GLSL 人字拼
       的做法；**长宽比必须是整数**，非整数时 p 空间会有缝（实测 1.5 / 2.5 都漏）。

       缝/倒角/渐变都复用矩形的四个边：局部坐标到四条边的最小值就是缝距，
       解析梯度用局部轴的 ±1 再转回 q 空间（竖板多一次轴交换）—— 与其它纹样
       共用同一套"手推梯度、不收面积平均"的规矩，所以缝不会出拉链齿。 */
    if (uPatKind > 3.5) {
      float A = max(2.0, floor(len / wid + 0.5));   // 长宽比取整（人字拼只对整数比成立）
      float W = wid;
      /* p = R(-45°)·q / W（单位：板宽） */
      vec2 p = vec2(qp.x + qp.y, -qp.x + qp.y) * (0.70710678 / W);
      p.x -= floor(p.y);                            // 每行错开一整块
      vec2 pm = vec2(mod(p.x, 2.0 * A), mod(p.y, 1.0));
      bool vert = pm.x >= A;
      vec2 loc = vert
        ? vec2(2.0 * A - ceil(pm.x) + pm.y, mod(pm.x, 1.0))
        : pm;
      /* 到最近的竖边 / 横边（米） */
      float dX = min(loc.x, A - loc.x) * W;
      float dY = min(loc.y, 1.0 - loc.y) * W;
      float dC = max(min(dX, dY), 0.0);
      /* 同网格分支：AA 宽度用光滑的 qp 足迹（fwidth(dC) 在人字拼里跳得更凶） */
      /* AA 过渡带宽：取像素足迹的 2 倍。1 倍时缝只有约一个像素宽，斜着看就是
       "一像素黑 + 旁边全白"——缝深拉到 1 就成了一串黑点；2 倍能把沿线的采样
       摊平（覆盖率沿线起伏从 2 倍降到 1.1 倍），代价只是缝略软。
       **下限只给 0.16 个缝宽**（参考场景同一个数）：给到 0.5 时，缝宽拉到十几
       毫米，过渡带比硬线本身还宽，黑线两边套一圈灰晕 —— 就是"锐利黑线 + 渐变"，
       和参考场景那种干净边缘不是一回事。 */
    float fpx = max(length(dFdx(qp)), length(dFdy(qp)));
    float fd = min(max(fpx * 2.0, seam * 0.16), seam * 2.0);

      /* 一个像素跨了几块板 → tint 的淡出（与网格纹样同一个口径） */
      float fpCell = max(fwidth(loc.x), fwidth(loc.y));
      float hbLod = 1.0 - smoothstep(0.12, 0.45, fpCell);

      /* 亚像素缝：斜坡保持 1 像素宽，把**墨量**按"缝宽/像素足迹"降下来。
         只拉伸斜坡的话，像素比越低缝越宽越淡 —— 那正是"缝晕开"。
         宽 w 的线落在 f 宽的像素里，覆盖率就是 w/f，能量守恒才不会糊。 */
      float ink = clamp(seam * 0.84 / max(fwidth(dC), 1e-6), 0.0, 1.0);
      cover = clamp((seam * 0.42 - dC) / max(fd, seam * 0.16) + 0.5, 0.0, 1.0) * ink;
      halo = 1.0 - smoothstep(0.0, seam * 1.9, dC);

      /* 倒角与解析梯度：方向取"最近的那条边"的局部轴，再转回 q。
         横板：q = W·R(+45)·loc；竖板：loc 是 p 的转置，轴交换一次。 */
      float Wh = (seam * 0.90 + 0.0025) * H3D_BEVEL;
      float Hh = min(0.0016 + max(0.0, seam - 0.005) * 0.08, 0.0026) * smoothstep(0.0, 0.35, uPatP.w);
      float pt = clamp(dC / Wh, 0.0, 1.0);
      vec2 axis = dX <= dY
        ? (loc.x < A * 0.5 ? vec2(1.0, 0.0) : vec2(-1.0, 0.0))
        : (loc.y < 0.5 ? vec2(0.0, 1.0) : vec2(0.0, -1.0));
      if (vert) axis = axis.yx;
      vec2 gd = vec2(axis.x + axis.y, -axis.x + axis.y) * 0.70710678;
      /* 像素足迹用**纹样坐标**的导数估，不用 fwidth(dC)：dC 是 min() 出来的分段
         线性场，在十字口和板端它的导数逐像素忽大忽小，gLod 跟着跳 →
         倒角在同一行像素里一会儿开一会儿关，缝边就是一排锯齿。
         qp 是光滑的，导数不会跳；斜缝上会高估 √2 倍，等于倒角早一点淡出，安全。 */
      float gpx = max(max(length(dFdx(qp)), length(dFdy(qp))), 1e-6);
      /* 倒角只在"缝够宽"时画：缝宽/像素 < 1.2 时完全不画，>3 才满强度。
         倒角是一条 5mm 宽的法线倾斜带，屏幕上只有一两个像素时它的坡度在
         像素之间跳变 —— 缝边就被画成一串珠子（珠光锯齿）。实测该机位
         seam/px ≈ 1.6，旧阈值 0.7~1.8 让它半开，珠子就在。 */
      float gLod = smoothstep(1.2, 3.0, seam / gpx);
      gradQ = (1.5707963 * Hh / Wh) * sin(3.14159265 * pt) * gd * (uPatAmt * gLod);

      /* 板心：q = W·R(+45)·p（见上面的映射），所以 p→q 要用**正** 45°：
         R(+45)·(x,y) = ((x−y)/√2, (x+y)/√2)。这个正负号很关键 ——
         写反了板心就落在镜像位置，跟随旋转会绕一个错的点转，
         每块板采到的是纹理里八竿子打不着的区域（表现为"两种方向的木纹
         缩放不一样、角度也不对"）。 */
      vec2 cLocal = vec2(A * 0.5, 0.5) - loc;
      vec2 cQ = qp + vec2(cLocal.x - cLocal.y, cLocal.x + cLocal.y) * (0.70710678 * W);
      float hsh = h3dHash(vec2(round(cQ.x / (W * 0.5)), round(cQ.y / (W * 0.5))), 7.0);
      tint = mix(1.0, 1.0 + (hsh - 0.5) * 2.0 * uPatTint, hbLod);

      cover *= uPatAmt;
      halo *= uPatAmt;
      tint = mix(1.0, tint, uPatAmt);
      if (uPatRot > 0.5) gradQ = gradQ.yx;

      /* ── 每格姿态：跟随旋转（人字拼）─────────────────────────────
         和方砖的随机镜像/转向是**同一个机制**：给基底纹理一个逐格的采样变换。
         这里只是把"镜像/随机转向"换成"沿板长方向的 ±90°"：
           · 横板长轴在 q 空间是 +45°，竖板是 +135°；
           · 采样坐标绕板心转 −φ → 木纹就顺着板长（相邻板差 90°，棋盘交替）。
         位移 poseDq 用 (R(−φ) − I)(q − 板心) 表示，注入段直接加到米制 uv 上；
         法线/整体凹凸不能靠位移推断，另给出角度与板心（注入段用切基旋转世界坐标）。 */
      poseDq = vec2(0.0);
      if (uPatAmt > 0.001 && uPatPose > 3.5) {
        /* φ 是"基底纹理 u（木纹）要摆到 q 空间的哪个方向"。
           人字拼的两族板本来就在 ±45°：把基底整张料按**纹样自身的 45°**
           转过一次、再绕**每块板自己的板心**定位，族与族之间自然错开 90°
           （拼接位移 (R(−φ)−I)(q−板心) 已经带上了板心，别再按族加 45° ——
           那样会两族同向，木纹不跟板走）。90° 变体就是 φ 再加 90°。 */
        float phi = 0.78539816 + (uPatPose > 4.5 ? 1.57079633 : 0.0);
        float cphi = cos(phi);
        float sphi = sin(phi);
        vec2 pvRot = qp - cQ;
        vec2 prRot = vec2(cphi * pvRot.x + sphi * pvRot.y,
                          -sphi * pvRot.x + cphi * pvRot.y);
        /* 离缝 3 像素内把"跟随旋转"收回到 0。两件事都靠它：
           · 基底采样坐标在板两侧不同（板心不同），不收就是一条硬边 —— 放大看是
             一串台阶，而且颜色/法线贴图在缝上会错开半个纹样；
           · 整体凹凸的法线吃 dFdx(噪声)，采样位置一跳，导数是尖峰 → 珠光锯齿。
           收位移（不是收结果）对贴图是安全的：过渡带里只是沿一个方向把纹理糊一下，
           宽度就两三个像素，压在缝里看不见。远景整块板不到 3 像素时自然整体淡出。 */
        /* poseFade 只给**整体凹凸**那层收手（见函数头）。颜色这一层必须完整变换：
           乘上 fade 等于在缝两侧各铺一条 3×AA 宽的过渡带，采样坐标在带里于两种
           姿态之间插值 —— 纹理被挤平、导数变大、mip 掉级，看着就是缝边糊一圈。 */
        poseFade = smoothstep(0.0, 3.0 * fd, dC);
        poseDq = prRot - pvRot;
        /* 整层旋转是转置（反射），角度跟着镜像；否则细节层的世界旋转方向会反 */
        poseAngle = uPatRot > 0.5 ? phi : -phi;
        poseCenter = uPatRot > 0.5 ? cQ.yx : cQ;
        if (uPatRot > 0.5) poseDq = poseDq.yx;
      }
      return;
    }

    vec2 fq = fwidth(qp);

    /* 一个像素跨了几块料 → 0 表示还能分辨缝，1 表示整块料都装进一个像素了 */
    float lod = 1.0 - smoothstep(0.12, 0.45, max(fq.x / len, fq.y / wid));

    float ry = floor(qp.y / wid);
    float fv = qp.y / wid - ry;
    float cx = floor(qp.x / len);
    float fu = qp.x / len - cx;
    /* 错缝只对板条有意义：整排沿板长方向平移，竖缝自然错开，横缝始终贯穿。
       两条规则二选一（legacy 面板的「随机错位」勾选）：
       · 随机：每行各自取 0~1 个板长的相位（uPatP.y 是幅度，1 = 满幅）；
       · 规则：每 uPatRows 行一循环，一个周期累计错开 uPatP.x 个板长。
       两者同时生效会把同一行的相位叠两次、格边对不上缝，所以随机优先。
       相位必须取模到一个板长内：off 一旦超过 len 就和 0 等价，而浮点会越走越大，
       远处的哈希精度先崩（这是 legacy 里专门写过的一条）。 */
    float off = 0.0;
    if (uPatKind < 1.5) {
      if (uPatP.y > 0.001) {
        off = h3dHash(vec2(ry, 3.71), 5.0) * uPatP.y * len;
      } else {
        float nr = max(uPatRows, 1.0);
        off = mod(mod(ry, nr) * (uPatP.x / nr), 1.0) * len;
      }
      float x = qp.x + off;
      cx = floor(x / len);
      fu = x / len - cx;
    }

    float dA = min(fu, 1.0 - fu) * len;      // 到最近一条竖缝（米）
    float dB = min(fv, 1.0 - fv) * wid;      // 到最近一条横缝（米）
    /* 两个方向的单位方向场，指向板内 —— 也就是 ∇d 的方向。
       解析梯度要用它：距离场是分段线性的，方向只有 ±x / ±y 四种取值。 */
    vec2 gA = vec2(fu < 0.5 ? 1.0 : -1.0, 0.0);
    vec2 gB = vec2(0.0, fv < 0.5 ? 1.0 : -1.0);
    /* 条纹没有竖缝：把 dA 抬到无穷远、方向场也归零，缝只在 v 方向出现。
       方向场必须一起归零 —— 只把距离抬高的话，mix(gB, gA, hm) 在 hm 不严格为 0
       时仍会掺进一个横向量，条纹的法线就会斜着倒。 */
    if (uPatKind > 1.5 && uPatKind < 2.5) {
      dA = 1e3;
      gA = vec2(0.0);
    }

    /* 先算"缝宽有几个像素"，再决定要不要给缝加宽窄起伏。
       缝只有一两个像素时，抖一下就会让像素中心一会儿落在缝里、一会儿落在
       板面，缝被切成一串虚线。参考场景没这一步（它不放大到这种掠射角）。 */
    float dC0 = max(min(dA, dB), 0.0);
    /* 过渡带（AA 斜坡）的宽度：取"像素在缝上跨过多远"与**半个缝宽**里的大者。
       只靠 fwidth(dC0) 不行：dC0 在缝上是 V 形尖角，它的导数在 2×2 quad 里忽大忽小，
       同一个缝在不同像素上的覆盖率就会一跳一跳 —— 5.5mm 板缝在 2~4m 处被画成
       一串"虚线点"就是这么来的。把下限抬到半个缝宽，过渡带至少和缝同量级，覆盖率连续。 */
    /* AA 过渡带宽度用**光滑的纹样坐标足迹**估，不用 fwidth(dC0)：
       dC0 是 min() 出来的分段线性场，导数在拐角和错缝处逐像素忽大忽小，
       缝心的覆盖率就跟着一跳一跳 —— 缝深拉到 1 时（缝是近黑色）表现为一串黑点。
       qp 是光滑的，导数不会跳；斜缝上会高估 √2 倍，等于过渡带略宽，安全。 */
    /* AA 过渡带宽：取像素足迹的 2 倍。1 倍时缝只有约一个像素宽，斜着看就是
       "一像素黑 + 旁边全白"——缝深拉到 1 就成了一串黑点；2 倍能把沿线的采样
       摊平（覆盖率沿线起伏从 2 倍降到 1.1 倍），代价只是缝略软。
       **下限只给 0.16 个缝宽**（参考场景同一个数）：给到 0.5 时，缝宽拉到十几
       毫米，过渡带比硬线本身还宽，黑线两边套一圈灰晕 —— 就是"锐利黑线 + 渐变"，
       和参考场景那种干净边缘不是一回事。 */
    float fpx = max(length(dFdx(qp)), length(dFdy(qp)));
    float fd = min(max(fpx * 2.0, seam * 0.16), seam * 2.0);
    /* 缝边"每格姿态"要收手：绕格心转会让基底采样坐标在格边跳变，缝上就是一条
       硬边（放大看是一串台阶）。在缝宽量级的过渡带里把位移收回到 0，两侧都回到
       "不转"，纹理就连续了；带内只是把纹理沿一点方向糊一下，被缝压住看不见。 */
    poseFade = smoothstep(0.0, 3.0 * fd, dC0);
    float wobAmt = lod;
    float wob = 1.0 + (sin(qp.x * 8.3 + qp.y * 5.7) * 0.5 + sin(qp.x * 17.1 - qp.y * 11.9) * 0.22) * 0.07 * wobAmt;

    /* 几何用二次 smooth-min 把十字口磨圆。
       硬 min 的等值线在 45° 中线上拐硬弯，法线在那儿折一下，会长出一排"拉链"齿；
       而颜色仍用硬 min——暗线是"缝口"的形状，交汇处该是干净的 T 形直角。 */
    float k = seam * 0.65;
    float hm = clamp(0.5 + 0.5 * (dB - dA) / k, 0.0, 1.0);
    float dGeo = max(mix(dB, dA, hm) - k * hm * (1.0 - hm), 0.0) * wob;
    float dC = max(min(dA, dB), 0.0) * wob;
    /* 几何方向场：和 smooth-min 用同一个权重混，十字口处法线连续地转过去。
       它是 ∇dGeo 的方向（wob 的链式项省掉：幅度只有 ±7%，且只在 d/W 很小时
       起作用，看不见）。 */
    vec2 gd = normalize(mix(gB, gA, hm) + vec2(1e-5));

    /* fd 是上面按未抖动的 dC0 求出来的：用抖动后的 dC 求导会把 wob 的
       高频一起算进软边宽度，掠射角下软边忽宽忽窄，缝又变回虚线。 */
    /* 缝口：中间一条硬暗线，宽度跟缝宽走。1 - smoothstep 的软边在这里够用，
       因为宽度已经按像素导数归一化了。 */
    /* 亚像素缝的墨量（理由见人字拼分支同一处注释）：斜坡不动，只把该暗多少
       按"缝宽/像素足迹"降下来。否则像素比一低，缝就被摊成一条又宽又淡的带子。 */
    float ink = clamp(seam * 0.84 / max(fwidth(dC), 1e-6), 0.0, 1.0);
    cover = clamp((seam * 0.42 - dC) / max(fd, seam * 0.16) + 0.5, 0.0, 1.0) * ink;
    halo = 1.0 - smoothstep(0.0, seam * 1.9, dC);


    /* 倒角：h(t) = 0.5 + 0.5·cos(πt)，两端斜率都是 0（缝底不鼓、外缘不折）。
       折线版的坡度是常数，缝一宽就成两条硬棱，像机加工削出来的角。
       坡宽跟着缝走（缝宽了倒角也得宽，否则 19mm 配 5mm 坡就是刀口），
       坡深封顶 —— 真实板边倒角只有一两毫米。 */
    float W = (seam * 0.90 + 0.0025) * H3D_BEVEL;
    float H = min(0.0016 + max(0.0, seam - 0.005) * 0.08, 0.0026) * smoothstep(0.0, 0.35, uPatP.w);
    float pt = clamp(dGeo / W, 0.0, 1.0);
    /* 高度剖面 h(t) = -H·(0.5 + 0.5·cos(πt))，t=0 缝底、t=1 板面。
       这里只留 t：颜色那一步早定了形状（cover/halo），高度只用来出梯度。 */

    /* 每块板自己的深浅：地板是一块块拼的，不可能齐平。
       checker 用格子的奇偶取正负：同一格永远同一个方向，拼出来才是棋盘。 */
    float hsh = h3dHash(vec2(cx, ry), 7.0);
    if (uPatKind > 2.5) {
      hsh = mod(cx + ry, 2.0) < 0.5 ? 0.25 : 0.75;
    }
    tint = 1.0 + (hsh - 0.5) * 2.0 * uPatTint;

    /* ── 远了：只把"每块色差"收回 1（它是高频，留着就是噪点） ────────────
       缝**不做**面积收敛。这里曾经有一段 cover = mix(area, cover, seamLod)：
       想把亚像素的缝换成"整块料暗 1.7%"，避免画成断线。结果是反的 ——
       seamLod 本身按屏幕导数逐像素算，在过渡区里这个像素走面积、旁边那个像素
       还画线，缝就成了忽明忽暗的一串点（实测走样误差 p99 11~12/255，全落在缝上）。
       参考场景（legacy/scene.html 的 patGrid）从来不这么干：它就靠 fwidth 的软边，
       让远处的缝自然摊平成一条发虚的带子。照它做 + 上面的最小过渡带，
       同一机位 p99 降到 2（对照：整层关掉是 1）。 */
    tint = mix(1.0, tint, lod);

    /* ── 解析梯度（scene 的做法）──────────────────────────────────────
       height = -H·groove，groove = 0.5+0.5cos(πt)，所以
       dh/dd = +πH/(2W)·sin(πt)（正：离缝越远越高），方向就是 gd。
       为什么手推而不用 dFdx：dFdx 是 2×2 quad 内的差分，槽只有五六个像素宽，
       相邻 quad 的差分行列不同 —— 缝边会有一排 2px 周期的亮暗齿（"拉链"）。
       这个图案解析可导，直接求导得到逐像素精确的坡度，齿从源头消失。

       幅度必须再按"缝有几个像素宽"收掉：一像素盖住多条缝时，正确的滤波结果
       是"平"，而解析梯度与距离无关 —— 不收的话远处地板会闪。
       （dFdx 这条路是白捡这个淡出的：高度差除以大足迹自然趋 0。换成解析就得自己补。）
       注意 gate 用的是**未封底的** fwidth(dC0)：它才代表真实的像素足迹。 */
    /* 像素足迹用纹样坐标的导数估（理由见人字拼分支同一处注释）：
       fwidth(dC0) 在缝的拐角处逐像素跳动，倒角会跟着一格一格地开关 —— 锯齿。 */
    float gpx = max(max(length(dFdx(qp)), length(dFdy(qp))), 1e-6);
    float gLod = smoothstep(0.7, 1.8, seam / gpx);
    gradQ = (1.5707963 * H / W) * sin(3.14159265 * pt) * gd * (uPatAmt * gLod);
    /* 换过轴就要把梯度换回真实 q 空间：qp = q.yx 是个转置，
       ∂/∂q = (∂/∂qp.y, ∂/∂qp.x)，所以分量交换、不用取负。 */
    if (uPatRot > 0.5) gradQ = gradQ.yx;

    cover *= uPatAmt;
    halo *= uPatAmt;
    tint = mix(1.0, tint, uPatAmt);

    /* ── 每格姿态（三选一：随机镜像 / 随机转向 / 棋盘格隔块 90°）────────
       缝是格边，姿态变换之后仍然落在同一条缝上 —— 所以这一层**不动缝**，
       只把"基底纹理在本格内的采样坐标"挪一下：相邻几块板的木纹不再一模一样。
       绕格心做：格心必须在这里算，板条有错缝偏移，外面自己 floor(q / cell)
       会算出跨了两块板的中心，绕那个点翻转，缝两边直接错半块。
       位移最后换回真实 q 空间（qp = q.yx 的转置），调用方直接加在基底 uv 上。 */
    poseDq = vec2(0.0);
    if (uPatAmt > 0.001 && uPatPose > 0.5) {
      vec2 pv = qp - vec2((cx + 0.5) * len - off, (ry + 0.5) * wid);
      vec2 pr = pv;
      if (uPatPose < 1.5) {
        /* 1 随机镜像：翻 x / 翻 y / 两轴都翻。随机数只跟格号有关 → 整格一个姿态 */
        float pm = floor(h3dHash(vec2(cx, ry) + vec2(11.7, 5.3), 3.0) * 3.0);
        vec2 mfl = vec2((pm < 0.5 || pm > 1.5) ? -1.0 : 1.0, pm > 0.5 ? -1.0 : 1.0);
        pr = pr * mfl;
      } else if (uPatPose < 2.5) {
        /* 2 随机转向：0 / 90 / 180 / 270 四选一。只对方形格成立（转 90° 尺寸才守恒），
           由调用方在写 uniform 时按格子是否为正方形把关。 */
        float pk = floor(h3dHash(vec2(cx, ry) + vec2(2.9, 7.1), 4.0) * 4.0);
        vec2 pr0 = pr;
        if (pk > 0.5 && pk < 1.5) pr = vec2(pr0.y, -pr0.x);
        else if (pk > 1.5 && pk < 2.5) pr = -pr0;
        else if (pk > 2.5) pr = vec2(-pr0.y, pr0.x);
      } else {
        /* 3 棋盘格错位旋转：按格子奇偶隔一块转 90°（确定性，不是随机） */
        if (mod(cx + ry, 2.0) > 0.5) pr = vec2(pr.y, -pr.x);
      }
      /* 同人字拼：颜色层不乘 poseFade（理由见上） */
      poseDq = pr - pv;
      if (uPatRot > 0.5) poseDq = poseDq.yx;
    }
  }
`;

export interface PatternUniforms {
  uPatCell: { value: Vector2 };
  uPatP: { value: Vector4 };
  uPatRows: { value: number };
  uPatTint: { value: number };
  uPatColor: { value: Color };
  uPatAmt: { value: number };
  uPatKind: { value: number };
  uPatRot: { value: number };
  uPatPose: { value: number };
}

const KIND_CODE: Record<NormalizedPattern['kind'], number> = {
  plank: 0, tile: 1, stripe: 2, checker: 3, herringbone: 4,
};

/** 把一条纹样写进已有的 uniform 槽（不换对象：材质已经编译过，换对象等于没写） */
export function writePatternUniforms(
  u: PatternUniforms, p: NormalizedPattern, amount: number,
): void {
  u.uPatCell.value.set(p.cell[0], p.cell[1]);
  u.uPatP.value.set(p.offset, p.jitter, p.seam, p.depth);
  u.uPatRows.value = p.rows;
  u.uPatTint.value = p.tint;
  u.uPatColor.value.set(p.color);
  u.uPatAmt.value = clampNum(amount, 0, 1);
  u.uPatKind.value = KIND_CODE[p.kind] ?? 0;
  u.uPatRot.value = p.rotate ? 1 : 0;
  /* 姿态是一个枚举，落成 0/1/2/3。生成侧把关两条：
     · 转向类（random 90° / 棋盘格 90°）只对正方形格成立 —— 非方形格转 90° 尺寸不守恒，
       基底会被拉变形；
     · 'tileRotate' 只属于方砖（板条的隔块转 90° 不是正交格网）。
     越界的值静默降级成 'none'：API 是公开的，调用者可能从旧数据里带过来。 */
  const square = Math.abs(p.cell[0] - p.cell[1]) <= p.cell[0] * 0.02;
  const isTile = p.kind === 'tile';
  let poseCode = 0;
  const isHerring = p.kind === 'herringbone';
  if (isHerring) {
    /* 人字拼两种"跟随"：沿板长（4）/ 再转 90°（5）（颜色/法线/整体凹凸一起转） */
    if (p.pose === 'followRotate') poseCode = 4;
    else if (p.pose === 'followRotate90') poseCode = 5;
  } else if (p.pose === 'mirror') poseCode = 1;
  else if (p.pose === 'rotate4' && square) poseCode = 2;
  else if (p.pose === 'tileRotate' && square && isTile) poseCode = 3;
  u.uPatPose.value = poseCode;
}

export function patternUniforms(p: NormalizedPattern | null, amount = 1): PatternUniforms | null {
  if (!p) return null;
  const u: PatternUniforms = {
    uPatCell: { value: new Vector2() },
    uPatP: { value: new Vector4() },
    uPatRows: { value: p.rows },
    uPatTint: { value: p.tint },
    uPatColor: { value: new Color() },
    uPatAmt: { value: amount },
    uPatKind: { value: KIND_CODE[p.kind] ?? 0 },
    uPatRot: { value: p.rotate ? 1 : 0 },
    uPatPose: { value: 0 },
  };
  writePatternUniforms(u, p, amount);
  return u;
}
