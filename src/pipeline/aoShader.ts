/**
 * 屏幕空间 AO：半分辨率，12 抽样 + 逐像素抖动。
 *
 * 依赖深度重建世界坐标与法线，不看法线缓冲。三个关键点（都是踩出来的）：
 * - 法线只在"深度更接近本像素"的一侧取差分，否则轮廓处会翻向、出现假暗边
 * - 采样起点沿法线抬离表面，否则共面邻点的量化误差会积成同心条纹
 * - 黄金角螺旋 + 逐像素抖动，固定螺旋在低分辨率下会留下规则环纹
 */
import { Matrix4, Vector2, Vector3 } from 'three';
import { QUAD_VERT } from './quad.js';

export const AOShader = {
  name: 'HomeAOShader',
  uniforms: {
    tDiffuse: { value: null as unknown },
    uDepth: { value: null as unknown },
    /** camWorld · projInv，CPU 侧乘好，省掉每采样点两次 mat4 乘法 */
    uVP: { value: new Matrix4() },
    uCamPos: { value: new Vector3() },
    uRes: { value: new Vector2(1, 1) },
    uProjScale: { value: 1 },
    uRadius: { value: 0.62 },
    uStrength: { value: 2.6 },
  },
  vertexShader: QUAD_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D uDepth;
    uniform mat4 uVP;
    uniform vec3 uCamPos;
    uniform vec2 uRes;
    uniform float uProjScale;
    uniform float uRadius;
    uniform float uStrength;
    varying vec2 vUv;

    const float SKY = 0.99999;

    vec3 wpos(vec2 uv, float d) {
      vec4 c = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      vec4 v = uVP * c;
      v /= v.w;
      return v.xyz;
    }

    void main() {
      float d = texture2D(uDepth, vUv).x;
      if (d >= SKY) { gl_FragColor = vec4(1.0); return; }

      vec2 t = 1.0 / uRes;
      float dL = texture2D(uDepth, vUv - vec2(t.x, 0.0)).x;
      float dR = texture2D(uDepth, vUv + vec2(t.x, 0.0)).x;
      float dD = texture2D(uDepth, vUv - vec2(0.0, t.y)).x;
      float dU = texture2D(uDepth, vUv + vec2(0.0, t.y)).x;

      vec3 cam = uCamPos;
      vec3 p = wpos(vUv, d);
      vec3 toCam = cam - p;

      /* 法线重建：优先用**中心差分**（左右/上下都有效且没有跨界时取 pR-pL）。
         只在一边有效、或者两侧深度差说明已经跨到别的物体上时，才退回
         "取更接近本像素那一侧"的老办法——那是为了物体轮廓不长假暗边。

         为什么必须中心差分：掠射角看大平面时，abs(dR-d) 与 abs(d-dL) 几乎相等，
         深度量化的一个 ULP 就能让这个比较逐像素翻转；而两条分支给出的向量长度
         不同（近的一边投影更短），法线于是跟着左右摆。表现出来就是墙面上一条条
         等距竖纹 —— 把法线缓冲直接贴屏能看得很清楚。中心差分没有"二选一"，
         这个不稳定源就没了。 */
      vec3 dx = vec3(0.0), dy = vec3(0.0);
      bool bothX = dL < SKY && dR < SKY && abs(dR - dL) <= 0.01 * d;
      bool bothY = dD < SKY && dU < SKY && abs(dU - dD) <= 0.01 * d;

      if (bothX) {
        dx = wpos(vUv + vec2(t.x, 0.0), dR) - wpos(vUv - vec2(t.x, 0.0), dL);
      } else if (dR < SKY && abs(dR - d) <= abs(d - dL)) {
        dx = wpos(vUv + vec2(t.x, 0.0), dR) - p;
      } else if (dL < SKY) {
        dx = p - wpos(vUv - vec2(t.x, 0.0), dL);
      }

      if (bothY) {
        dy = wpos(vUv + vec2(0.0, t.y), dU) - wpos(vUv - vec2(0.0, t.y), dD);
      } else if (dU < SKY && abs(dU - d) <= abs(d - dD)) {
        dy = wpos(vUv + vec2(0.0, t.y), dU) - p;
      } else if (dD < SKY) {
        dy = p - wpos(vUv - vec2(0.0, t.y), dD);
      }

      vec3 n;
      if (length(dx) < 1e-5 || length(dy) < 1e-5) {
        /* 退化（细到一个像素的轮廓）：用视线方向兜底。
           这里宁可漏算遮蔽，也不要在几何边上画出不存在的暗边 */
        n = normalize(toCam);
      } else {
        n = normalize(cross(dx, dy));
        if (dot(n, toCam) < 0.0) n = -n;
      }

      float dist0 = max(length(toCam), 1e-3);

      /* 沿法线把采样起点抬离表面。共面的邻点会因为深度量化误差算出一个
         极小正点积，这些误差在平面上按采样环半径累积，就会画出一圈圈同心
         条纹（沙发顶面那种"拉链"纹就是这么来的） */
      vec3 origin = p + n * 0.012;

      const int STEPS = 12;
      const float RANGE = 1.5;
      float rmax = uRadius * RANGE;

      /* 抖动采样起点：固定螺旋在低分辨率下会留下规则的环状纹，
         逐像素抖一下就把这些纹路变成均匀噪点，再被后面的模糊抹掉。
         用整数混淆式 hash（和 noise.ts 同一套），不用 fract(sin(dot()))：
         后者在大面墙上没有更好也没有更坏，但它的输入是平滑的 uv，
         属于"靠 sin 放大误差"的用法，换成整数 hash 少一个可疑点。 */
      vec3 p3 = fract(vec3(gl_FragCoord.xyx) * vec3(0.1031, 0.1030, 0.0973));
      p3 += dot(p3, p3.yzx + 33.33);
      float jit = fract((p3.x + p3.y) * p3.z);
      float occ = 0.0;

      for (int i = 0; i < STEPS; i++) {
        float fi = float(i) + jit;
        float a = 2.3999632 * fi;                       // 黄金角，采样点自然散开
        float r = sqrt((fi + 0.5) / float(STEPS)) * uRadius;
        float px = r * uProjScale / dist0;               // 世界半径 → 屏幕像素
        vec2 uv2 = vUv + vec2(cos(a), sin(a)) * px * t;

        float d2 = texture2D(uDepth, uv2).x;
        if (d2 >= SKY) continue;

        vec3 v = wpos(uv2, d2) - origin;
        float dl = length(v);

        /* 跨界样本（落到别的物体或背景上）：当作"未遮蔽"，直接跳过。
           分母仍然是满 STEPS，所以轮廓处的像素不会因为丢样本而整圈变亮 */
        if (dl < 1e-4 || dl > rmax) continue;

        /* 采样点必须**真的在上方**。掠射角看大平面（墙、地板）时，相邻像素的
           深度差极小，24 位深度量化误差沿视线被放得很大，共面邻点会被算出一个
           百分之几的 nd。12 个样本的半径一叠，就在墙上画出一排等距竖纹。
           真转角处 nd 是 0.3 以上，减掉 0.02 不伤遮蔽，只削掉这点共面误差。 */
        float nd = dot(n, v / dl) - 0.02;
        if (nd <= 0.0) continue;
        occ += nd * (1.0 - dl / rmax);                    // 线性衰减，边界连续
      }
      occ /= float(STEPS);

      float ao = 1.0 - clamp(occ * uStrength, 0.0, 1.0);
      gl_FragColor = vec4(ao, ao, ao, 1.0);
    }
  `,
};
