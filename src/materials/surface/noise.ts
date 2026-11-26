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

  /* 分形叠加。per 每层翻倍，所以整层仍然是 per 的整数周期 */
  float h3dFbm(vec2 p, vec2 per, int oct, float seed) {
    float s = 0.0;
    float amp = 0.5;
    float tot = 0.0;
    for (int i = 0; i < 6; i++) {
      if (i >= oct) break;
      s += amp * h3dVNoise(p, per, seed);
      tot += amp;
      p *= 2.0;
      per *= 2.0;
      amp *= 0.5;
    }
    return s / max(tot, 1e-4);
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

  /* 按像素足迹淡出：0 = 这个频率已经低于像素分辨率，只剩平均值；1 = 还能分辨。
     这是解析式程序化材质的"mipmap"——没有它，远处的年轮会变成一片噪声（摩尔纹）。
     阈值放在 0.5 个周期/像素附近：再高就采样不足，图像上表现为随机跳变。 */
  float h3dFade(float freq, vec2 fp) {
    return 1.0 - smoothstep(0.35, 0.95, freq * max(fp.x, fp.y));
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
  uniform vec4 uP;
  uniform float uBump;
  varying vec2 vUvM;

  /* col：线性空间颜色（会乘到 diffuse 上，调用者的 tint 仍然生效）
     rough：0~1
     h：高度，无量纲，只有它的**梯度**有意义 */
  void h3dSurf(vec2 st, out vec3 col, out float rough, out float h);
`;
