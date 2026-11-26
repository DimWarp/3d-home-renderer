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

      /* 法线重建：只在"深度更接近本像素"的一侧取差分。
         固定用右/上邻点的话，邻点一旦跨到前景或背景（物体轮廓、桌腿、
         灯杆这些一两像素宽的地方全是这种情况），叉乘出来的法线会整个翻向，
         于是沿着轮廓出现一圈错位的假暗边——就是虚影的来源。 */
      vec3 dx = vec3(0.0), dy = vec3(0.0);
      if (dR < SKY && abs(dR - d) <= abs(d - dL))  dx = wpos(vUv + vec2(t.x, 0.0), dR) - p;
      else if (dL < SKY)                            dx = p - wpos(vUv - vec2(t.x, 0.0), dL);

      if (dU < SKY && abs(dU - d) <= abs(d - dD))  dy = wpos(vUv + vec2(0.0, t.y), dU) - p;
      else if (dD < SKY)                            dy = p - wpos(vUv - vec2(0.0, t.y), dD);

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
         逐像素抖一下就把这些纹路变成均匀噪点，再被后面的模糊抹掉 */
      float jit = fract(sin(dot(vUv, vec2(12.9898, 78.233))) * 43758.5453);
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

        float nd = max(0.0, dot(n, v / dl));              // 同一平面上的点 nd≈0，不会自遮蔽
        occ += nd * (1.0 - dl / rmax);                    // 线性衰减，边界连续
      }
      occ /= float(STEPS);

      float ao = 1.0 - clamp(occ * uStrength, 0.0, 1.0);
      gl_FragColor = vec4(ao, ao, ao, 1.0);
    }
  `,
};
