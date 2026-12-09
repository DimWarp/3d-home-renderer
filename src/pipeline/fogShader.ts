/**
 * 体积雾 + 窗口光轴（1/4 分辨率）。
 *
 * 雾是低频信号，降到 1/4 分辨率再双线性放大，肉眼几乎无差；而这个着色器是全屏
 * 最贵的一个（每像素 16 步 × 多层噪声），降到 1/16 像素量等于省 16 倍。
 *
 * 与参考场景的差别只有一个：房间体积盒、窗口矩形、太阳方向全部是 uniform，
 * 不再写死在 shader 里（库不能假设调用者的户型）。
 *
 * 输出：R = 雾浓度，G = 光束强度，A 固定 1。
 * 不用 alpha 传数据——半浮点缓冲的 alpha 在部分设备/驱动上读回来是失效值，
 * 颜色通道（AO 用的就是 R）验证过可靠。
 */
import { Matrix4, Vector3, Vector4 } from 'three';
import { QUAD_VERT } from './quad.js';

export const FogShader = {
  name: 'HomeFogShader',
  uniforms: {
    tDiffuse: { value: null as unknown },
    uDepth: { value: null as unknown },
    uProjInv: { value: new Matrix4() },
    uCamWorld: { value: new Matrix4() },
    /** 从场景指向太阳（与方向光 position - target 同向） */
    uSunDir: { value: new Vector3(0, 0.3, -1).normalize() },
    uSunColor: { value: new Vector3(0.85, 0.9, 1) },
    uDensity: { value: 0.012 },
    uShaftGain: { value: 0.16 },
    uUniform: { value: 0.45 },
    uTime: { value: 0 },
    /** 体积盒 */
    uBoxMin: { value: new Vector3(-5.74, 0, -4.74) },
    uBoxMax: { value: new Vector3(5.8, 3.6, 4.8) },
    /** 窗口平面：法向 + 面内两轴 + 平面位置 + 矩形 + 边缘过渡 */
    uWinNormal: { value: new Vector3(0, 0, 1) },
    uWinU: { value: new Vector3(1, 0, 0) },
    uWinV: { value: new Vector3(0, 1, 0) },
    uWinAt: { value: 0 },
    uWinRect: { value: new Vector4(0, 0, 0, 0) },
    uWinSoft: { value: 0.25 },
    uHasWin: { value: 0 },
    /* 太阳的阴影贴图：光轴要能被墙 / 关着的门挡住。
       窗口遮罩只回答"这个点连不连得通窗户"，回答不了"中间有没有东西挡着" ——
       隔断墙和关着的门就在那条通道上，但遮罩看不见它们。 */
    /* 光轴遮挡体（射线-盒求交）：最多 8 个轴对齐盒。
       不用阴影贴图采样 —— 那个要额外一个 sampler2D，实测在部分真实 GPU 上
       会让整趟雾 pass 失效（雾彻底消失）。纯算术各后端一致。 */
    uBlockMin: { value: Array.from({ length: 8 }, () => new Vector3(1e9, 1e9, 1e9)) },
    uBlockMax: { value: Array.from({ length: 8 }, () => new Vector3(-1e9, -1e9, -1e9)) },
    uBlockCount: { value: 0 },
  },
  vertexShader: QUAD_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D uDepth;
    uniform mat4 uProjInv;
    uniform mat4 uCamWorld;
    uniform vec3 uSunDir;
    uniform vec3 uSunColor;
    uniform float uDensity;
    uniform float uShaftGain;
    uniform float uUniform;
    uniform float uTime;
    uniform vec3 uBoxMin;
    uniform vec3 uBoxMax;
    uniform vec3 uWinNormal;
    uniform vec3 uWinU;
    uniform vec3 uWinV;
    uniform float uWinAt;
    uniform vec4 uWinRect;
    uniform float uWinSoft;
    uniform float uHasWin;
    varying vec2 vUv;

    /* Henyey-Greenstein 相位函数（g=0 时归一化为 1）。
       真实空气的散射有强烈方向性：朝光源看时前向散射最强，这就是丁达尔效应——
       "光柱"只在逆光时才看得见。各向同性的写法任何角度看都一样亮，
       所以永远像蒙了一层灰，而不是一束光。 */
    float phaseHG(float c, float g) {
      float g2 = g * g;
      return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * c, 1e-3), 1.5);
    }

    float hash31(vec3 p) {
      p = fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3));
      p *= 17.0;
      return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
    }
    float vnoise(vec3 p) {
      vec3 i = floor(p);
      vec3 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(mix(hash31(i),                hash31(i + vec3(1,0,0)), f.x),
            mix(hash31(i + vec3(0,1,0)),  hash31(i + vec3(1,1,0)), f.x), f.y),
        mix(mix(hash31(i + vec3(0,0,1)),  hash31(i + vec3(1,0,1)), f.x),
            mix(hash31(i + vec3(0,1,1)),  hash31(i + vec3(1,1,1)), f.x), f.y),
        f.z);
    }
    float fbm3(vec3 p) {
      float a = 0.5, s = 0.0;
      for (int i = 0; i < 3; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; }
      return s;
    }

    /* 解析遮挡：从 p 朝太阳走，看这条射线是否穿过窗口矩形。
       过渡带宽度就是"半影"：窗口离墙有厚度，边缘的光本来就会柔开一点，
       但不能柔太多——超过 0.4m 时整束光从侧面看就糊成一团没边界的白，
       再叠上噪声，只剩"一团一团的雾"。 */
    float windowMask(vec3 p) {
      if (uHasWin < 0.5) return 0.0;
      float denom = dot(uSunDir, uWinNormal);
      if (abs(denom) < 1e-4) return 0.0;
      float t = (uWinAt - dot(p, uWinNormal)) / denom;
      if (t <= 0.0) return 0.0;
      vec3 h = p + uSunDir * t;
      float u = dot(h, uWinU);
      float v = dot(h, uWinV);
      /* uWinRect = [uMin, vMin, uMax, vMax]（IR 的 aperture.rect 顺序）。
      /* uWinRect = [uMin, vMin, uMax, vMax]（IR 的 aperture.rect 顺序）。
         **取对分量**：u 用 .x/.z，v 用 .y/.w。以前 u 的上界错取了 .y（vMin）、
         v 的下界错取了 .z（uMax），于是遮罩成了 4.3m×3.2m 的一个大窗口 ——
         比真窗宽 1.8m、还往下糊到地板以下，光柱自然"比光还宽"，
         窗右边那面墙也跟着透光。 */
      float mx = smoothstep(uWinRect.x, uWinRect.x + uWinSoft, u)
               * (1.0 - smoothstep(uWinRect.z - uWinSoft, uWinRect.z, u));
      float my = smoothstep(uWinRect.y, uWinRect.y + uWinSoft, v)
               * (1.0 - smoothstep(uWinRect.w - uWinSoft, uWinRect.w, v));
      return mx * my;
    }

    uniform vec3 uBlockMin[8];
    uniform vec3 uBlockMax[8];
    uniform float uBlockCount;

    /* 从 p 朝太阳走，是否被某个遮挡盒挡住。
       slab 法：把射线分别投到三对平行平面上求区间，三段区间的交集非空即命中。
       光轴用平均法算（不积分路径），所以只要"这条通道上有东西"就够了，
       不需要真实的进入距离。 */
    float blockerMask(vec3 p) {
      if (uBlockCount < 0.5) return 1.0;
      vec3 inv = 1.0 / (uSunDir + step(abs(uSunDir), vec3(1e-6)) * 1e-6);
      for (int i = 0; i < 8; i++) {
        if (float(i) >= uBlockCount) break;
        vec3 ta = (uBlockMin[i] - p) * inv;
        vec3 tb = (uBlockMax[i] - p) * inv;
        vec3 tn = min(ta, tb);
        vec3 tf = max(ta, tb);
        float t0 = max(max(tn.x, tn.y), max(tn.z, 0.002));
        float t1 = min(min(tf.x, tf.y), tf.z);
        if (t1 > t0) return 0.0;
      }
      return 1.0;
    }

    /* 体积盒进出点。视线分量接近 0 时 1/0 会出 inf，再乘上 (lo-o) 就是 NaN，
       所以给分量垫一个极小的正偏移。 */
    vec2 roomBox(vec3 o, vec3 d) {
      vec3 den = d + step(abs(d), vec3(1e-5)) * 1e-5;
      vec3 inv = 1.0 / den;
      vec3 ta = (uBoxMin - o) * inv;
      vec3 tb = (uBoxMax - o) * inv;
      vec3 tn = min(ta, tb);
      vec3 tf = max(ta, tb);
      return vec2(max(max(tn.x, tn.y), tn.z), min(min(tf.x, tf.y), tf.z));
    }

    void main() {
      float d = texture2D(uDepth, vUv).x;
      vec3 cam = (uCamWorld * vec4(0.0, 0.0, 0.0, 1.0)).xyz;

      vec4 clip = vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      vec4 view = uProjInv * clip;
      view /= view.w;
      vec3 world = (uCamWorld * vec4(view.xyz, 1.0)).xyz;

      vec3 ray = world - cam;
      float dist = length(ray);
      ray /= max(dist, 1e-4);

      /* 只在"房间的体积盒"里步进，而不是从相机一路走过来。
         相机默认站在房间外十几米，从相机起算的那几米全落在空气里，
         一步都没踏进房间——光轴恒等于 0，雾也只剩几个千分点，开关当然"没区别"。
         先求视线与盒子的进出点，只在盒内积分：不管相机退多远，穿进房间的
         那一段一定被采到。 */
      vec2 tb = roomBox(cam, ray);
      float t0 = max(tb.x, 0.0);
      float t1 = min(tb.y, dist);
      if (t1 <= t0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }

      float span = t1 - t0;
      const int STEPS = 16;
      float stepLen = span / float(STEPS);

      float dens = 0.0;
      float shaft = 0.0;

      /* 逐像素抖动起点。16 个等距采样会让所有像素都在同样的距离上取值，
         叠起来就是一条条灰白色的"层"。抖一下起点，层就摊成均匀细噪，
         再被 1/4 分辨率放大糊掉。 */
      float jit = fract(sin(dot(vUv, vec2(12.9898, 78.233))) * 43758.5453);
      vec3 p = cam + ray * (t0 + stepLen * jit);

      for (int i = 0; i < STEPS; i++) {
        p += ray * stepLen;
        /* 噪声场的相位锚定在**换轴前**的世界轴向上：旧(x, y, z) = 新(x, z, −y)。
           同一物理点在新旧两套世界里的坐标数值不同，直接拿新坐标采样会让整屋的
           雾缕换一套随机数 —— 换个坐标系不该改变任何像素。
           高度衰减与窗洞遮罩仍用新世界的 p（z 就是高度，物理上等价）。 */
        vec3 q = vec3(p.x, p.z, -p.y);
        /* 噪声尺度跟步长同量级（步长 ~0.6m，周期 ~1m）：尺度再大就成"墙上的
           霉斑"，再小就只剩纯噪点。 */
        float n = fbm3(q * 0.95 + vec3(0.0, uTime * 0.02, uTime * 0.015));
        /* 世界是 Z-up：高度沿 z（不是 three 习惯的 y） */
        float heightFall = exp(-max(p.z, 0.0) * 0.30);
        dens += n * heightFall * stepLen;
        /* 光轴要"竖着的丝"，不能是均匀的一团。给光轴单独采一次各向异性的
           噪声：水平频率高、竖直频率低，糊出来就是一根根纵向的雾缕。
           只用一层噪声（不是 fbm），否则每步采样量翻倍。
           再取三次方：太阳仰角低、窗口又大，整间屋子几乎都落在光的锥体里，
           用一次方的话每个像素都在加亮，加出来就是均匀的灰；压成三次方之后，
           只有最浓的那几缕雾才发光，明暗结构才出得来。
           竖直轴在 q 里是 y（换轴前的口径）：水平两轴给 2.1，竖直压到 0.45。 */
        float vs = vnoise(q * vec3(2.1, 0.45, 2.1) + vec3(0.0, uTime * 0.05, uTime * 0.03));
        /* 均匀度：噪声项与"实心"项按 uUniform 插值。0 = 全是雾缕（明暗分明），
           1 = 完全不调制，光柱只剩窗口几何挡出来的那一片亮区。
           实心项取 0.32 而不是 1.0：value noise 三次方的均值大约就是这个量级，
           这样拖滑杆时整体亮度基本不变，变的只有"结构"。 */
        float shaftN = mix(pow(vs, 3.0), 0.32, uUniform);
        shaft += windowMask(p) * blockerMask(p) * shaftN * stepLen;
      }

      dens *= uDensity;
      /* 光轴按"盒内路径长度"取平均，而不是直接积分。积分的话，站在屋里正对
         窗户时视线在光锥里要走七八米，退了十几米从外面看只穿过两三米——同一个
         参数，前者糊成白墙，后者几乎看不见。取平均以后亮度只跟"这一缕雾有多浓"
         有关，远近视角都稳，剩下的方向感交给相位函数。 */
      shaft = shaft / max(span, 1.0) * uShaftGain;
      /* 光束是"雾滴把阳光散射到眼睛里"，强度必须正比于雾的浓度：浓度 0 时
         空气里没有可散射的东西，光柱也该跟着消失（否则雾拖到 0、光束还挂在那里，
         等于两个参数各说各话）。上限压到 3 倍，免得浓度拉满时糊成一片白。 */
      shaft *= clamp(uDensity / 0.012, 0.0, 3.0);

      /* 贴脸的雾要淡出：相机在雾里也看不到"眼前"的雾滴，
         这一步同时把近景放大后的块状痕迹压掉。
         用"到表面的距离"，不是从相机到盒子入口的距离。 */
      float nearFade = smoothstep(0.7, 3.8, t1);

      float f = (1.0 - exp(-dens)) * nearFade;
      /* 透射衰减按盒内中点算：光穿过空气会变弱，远处光柱不该和近处一样亮。
         最后乘相位：逆光（视线朝太阳）时前向散射最强，背光时几乎看不见——
         这一步是"雾"变成"光柱"的关键。 */
      float trans = exp(-(t0 + span * 0.5) * 0.018);
      float cosT = dot(ray, uSunDir);
      float ph = phaseHG(cosT, 0.35);
      /* 线性项给均匀的"整束都在发光"，幂项把核心提亮：
         光柱有亮芯、边缘又能柔和地散开。 */
      float g = (shaft + pow(shaft, 1.7) * 0.75) * nearFade * trans * ph;

      gl_FragColor = vec4(f, g, 0.0, 1.0);
    }
  `,
};
