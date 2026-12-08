/**
 * 程序化材质用的 GLSL 噪声库。
 *
 * 三条硬要求，缺一个就会在画面里留下痕迹：
 * - **可平铺**：所有噪声按整数周期取模（`mod(i, per)`），所以一块料铺 7 次和铺 1 次
 *   在接缝处完全连续，不需要 fract(uv) 去强行对齐（那样会切出不连续的边）。
 * - **不用 `sin(dot())` 那种 hash**：它在某些驱动上按 |x| 变大而退化，表现为
 *   大面积出现斜条纹。这里用整数混淆式的 float hash。
 * - **octave 循环用常量上界 + break**，不在循环条件里放 uniform（GLSL ES 3.0 允许，
 *   但老的 ANGLE 编译器会展开成几十个分支）。
 */
export const NOISE_GLSL = /* glsl */ `
  float h3dHash(vec2 p, float seed) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973) + seed * 0.017);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  /* 周期性值噪声：per 是整数周期，mod 之后首尾接得上 */
  float h3dVNoise(vec2 p, vec2 per, float seed) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 i0 = mod(i, per);
    vec2 i1 = mod(i + 1.0, per);
    float n00 = h3dHash(i0, seed);
    float n10 = h3dHash(vec2(i1.x, i0.y), seed);
    float n01 = h3dHash(vec2(i0.x, i1.y), seed);
    float n11 = h3dHash(i1, seed);
    return mix(mix(n00, n10, u.x), mix(n01, n11, u.x), u.y);
  }

  /* 3D 值噪声：世界空间细节层用（不依赖 UV，所以合批后跨物体连成一片） */
  float h3dHash3(vec3 p, float seed) {
    vec3 p3 = fract(p * vec3(0.1031, 0.1030, 0.0973) + seed * 0.017);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float h3dVNoise3(vec3 p, float seed) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(h3dHash3(i,                    seed), h3dHash3(i + vec3(1, 0, 0), seed), f.x),
          mix(h3dHash3(i + vec3(0, 1, 0),     seed), h3dHash3(i + vec3(1, 1, 0), seed), f.x), f.y),
      mix(mix(h3dHash3(i + vec3(0, 0, 1),     seed), h3dHash3(i + vec3(1, 0, 1), seed), f.x),
          mix(h3dHash3(i + vec3(0, 1, 1),     seed), h3dHash3(i + vec3(1, 1, 1), seed), f.x), f.y),
      f.z);
  }

  /* 同上 + **解析梯度**（g = dN/dp，对噪声坐标 p）。整体凹凸的法线坡度用它，
     不用 dFdx(h3dVNoise3(p))：屏幕导数按 2×2 像素 quad 求，同一 quad 里四个像素
     拿到同一个导数 → 法线扰动在屏幕上就是 2×2 的马赛克（格宽接近 2 像素时整面墙
     变成"二维码"）。解析梯度逐像素独立，再细的格也分得开。
     值 = 三线性 smoothstep 展开式，梯度 = 对每一维的偏导：
       v  = k0 + k1·ux + k2·uy + k3·uz + k4·ux·uy + k5·uy·uz + k6·uz·ux + k7·ux·uy·uz
       dv/du = (k1 + k4·uy + k6·uz + k7·uy·uz, k2 + k4·ux + k5·uz + k7·ux·uz,
                k3 + k5·uy + k6·ux + k7·ux·uy)，再乘 du/df = 6f(1−f)。 */
  float h3dVNoise3G(vec3 p, float seed, out vec3 g) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);
    vec3 du = 6.0 * f * (1.0 - f);
    float a = h3dHash3(i, seed);
    float b = h3dHash3(i + vec3(1, 0, 0), seed);
    float c = h3dHash3(i + vec3(0, 1, 0), seed);
    float d = h3dHash3(i + vec3(1, 1, 0), seed);
    float e = h3dHash3(i + vec3(0, 0, 1), seed);
    float f1 = h3dHash3(i + vec3(1, 0, 1), seed);
    float g1 = h3dHash3(i + vec3(0, 1, 1), seed);
    float h = h3dHash3(i + vec3(1, 1, 1), seed);
    float k1 = b - a;
    float k2 = c - a;
    float k3 = e - a;
    float k4 = a - b - c + d;
    float k5 = a - c - e + g1;
    float k6 = a - b - e + f1;
    float k7 = -a + b + c - d + e - f1 - g1 + h;
    g = du * vec3(
      k1 + k4 * u.y + k6 * u.z + k7 * u.y * u.z,
      k2 + k4 * u.x + k5 * u.z + k7 * u.x * u.z,
      k3 + k5 * u.y + k6 * u.x + k7 * u.x * u.y);
    return a + k1 * u.x + k2 * u.y + k3 * u.z
         + k4 * u.x * u.y + k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
  }

  /* 周期性 Worley：圈绒的线圈 / 地毯的绒簇 / 皮革的裂纹 / 水磨石的石子都靠它。
     3×3 邻域取最近特征点；格心用 mod(g, per) 取 hash，所以跨过一块料的边界
     时相邻格还是同一批特征点，拼缝连续。jitter 0.9 接近满格，线圈才不排成方阵。
     f1 是到最近格心的距离（格为单位），f2 是第二近（皮革用 f2-f1 勾细胞裂纹），
     w 是该格的随机亮度，cv 是"该点到格心"的向量（水磨石按它转/拉石子）。 */
  void h3dWorley(vec2 p, vec2 per, float seed, out float f1, out float f2, out float w, out vec2 cv) {
    vec2 ip = floor(p);
    vec2 q = fract(p);
    f1 = 1e9;
    f2 = 1e9;
    w = 0.0;
    cv = vec2(0.0);
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 g = ip + vec2(float(x), float(y));
        vec2 cell = mod(g, per);
        vec2 jit = vec2(
          h3dHash(cell, seed),
          h3dHash(cell + vec2(17.0, 31.0), seed)
        ) - 0.5;
        vec2 r = g + 0.5 + jit * 0.9 - (ip + q);
        float d = dot(r, r);
        if (d < f1) {
          f2 = f1;
          f1 = d;
          w = h3dHash(cell + vec2(5.0, 11.0), seed);
          cv = r;
        } else if (d < f2) {
          f2 = d;
        }
      }
    }
    f1 = sqrt(f1);
    f2 = sqrt(f2);
  }

  /* 按像素足迹淡出：0 = 这个频率已经低于像素分辨率，只剩平均值；1 = 还能分辨。
     这是解析式程序化材质的"mipmap"——没有它，远处的年轮会变成一片噪声（摩尔纹）。

     窗口必须压在 Nyquist 以内：0.5 周期/像素就是采样极限，超过它的频率
     根本采不出来，留在着色器里只会变成摩尔纹。所以**全强度只到 0.18**，
     到 0.5 已经完全消失。曾经用 0.35~0.95，等于让一堆"采不动"的频率
     一路漏到画面上——那就是远地板看起来像编织网格的直接原因。 */
  float h3dFade(float freq, vec2 fp) {
    return 1.0 - smoothstep(0.18, 0.52, freq * max(fp.x, fp.y));
  }

  /* 各向异性版：频率本身是个向量时，**每个轴各算各的**，取大的那个。
     这不是"更宽松"，是唯一正确的算法：
       · 顺纹的细丝只有 y 方向有频率（fx=0），x 方向的像素走得再远也不影响
         它能不能采样——拿 freq*max(fp) 去判会把它提前淡掉，地面掠射角下
         木纹就整片消失（贴图加 aniso=8 能留住、解析式留不住的差别就在这）。
       · 年轮/导管孔是格点噪声，两个方向都有能量，max 取大的那个才安全。
     频率向量的两个分量写清楚，比传一个标量更不容易用错。 */
  float h3dFade2(vec2 freq, vec2 fp) {
    return 1.0 - smoothstep(0.18, 0.52, max(freq.x * fp.x, freq.y * fp.y));
  }

  /* Worley 专用带限：圆顶/线圈是径向结构，不像值噪声那样在 2~3 像素/周期
     就排成方格，所以窗口可以放宽到 0.35~0.7（≈1.4~2.9 像素/周期）。
     h3dFade 的 0.18~0.52 用在它身上会把近处 6mm 的圈绒提前抹平。 */
  float h3dFadeW(vec2 freq, vec2 fp) {
    return 1.0 - smoothstep(0.35, 0.70, max(freq.x * fp.x, freq.y * fp.y));
  }

  /* 带限 fbm：**每一层**按自己的频率判断能不能采，采不动的整层淡出。
     一个统一的 fade 只看基频，2×/4×/8× 的高层照样全速采样——那些频率已经
     超过像素分辨率，采出来就是摩尔纹：值噪声的格点排成十字，远处看起来
     像一块编织布。这是解析式材质唯一能替代 mipmap 的东西。

     淡出时按**还剩多少权重**归一化：高频层掉出去以后，剩下几层仍然撑满
     对比度，画面收敛到"低频结构"而不是褪成一片平均色；全都没了才回 0.5。

     （注意声明顺序：h3dFade 必须在它前面，GLSL 没有函数提升，反过来写
     编译立刻失败——而失败是静默的，材质会整块画黑。） */
  float h3dFbmLod(vec2 p, vec2 per, int oct, float seed, vec2 fp) {
    float s = 0.0;
    float amp = 0.5;
    float tot = 0.0;
    vec2 f = per;
    for (int i = 0; i < 6; i++) {
      if (i >= oct) break;
      float w = amp * h3dFade2(f, fp);
      s += w * h3dVNoise(p, per, seed);
      tot += w;
      p *= 2.0;
      per *= 2.0;
      f *= 2.0;
      amp *= 0.5;
    }
    return mix(0.5, s / max(tot, 1e-4), smoothstep(0.0, 0.10, tot));
  }

  float h3dSstep(float a, float b, float x) {
    float t = clamp((x - a) / max(b - a, 1e-6), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
  }
`;

/**
 * 所有基底共用的 uniform 与入口签名。
 *
 * `st` 是**块空间**坐标：`uv(米) / size(米)`，也就是"这是第几块料里的哪个位置"，
 * 一块料 = 0~1。所有频率都写成"一块料之内几个周期"，跟美术给的参数表一致。
 */
export const SURFACE_HEADER = /* glsl */ `
  uniform vec2 uSize;
  uniform vec3 uC0;
  uniform vec3 uC1;
  uniform vec3 uC2;
  uniform vec3 uC3;
  uniform vec4 uP;
  /* 木材内核的形状常量（WOOD_SHAPE）：uWd = 扭曲场频率/幅度、第二项幅度；
     uWd2 = 第二项频率、早材过渡起点、顺纹对比度。其它内核不用，声明了也无害。 */
  uniform vec4 uWd;
  uniform vec4 uWd2;
  uniform float uBump;
  uniform float uRoughAdd;
  varying vec2 vUvM;

  /* col：线性空间颜色（会乘到 diffuse 上，调用者的 tint 仍然生效）
     rough：0~1
     h：高度，无量纲，只有它的**梯度**有意义 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h);
`;
