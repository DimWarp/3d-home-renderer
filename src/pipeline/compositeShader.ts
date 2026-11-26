/**
 * 合成：AO 相乘 + 雾混合 + 景深，一趟做完。
 *
 * 顺序有物理含义：AO 说的是"这个表面收到的环境光少了多少"，雾说的是"表面和
 * 镜头之间那段空气散射进来的光"——两者不在一个图层上，让 AO 去压暗雾是错的
 * （转角处会连空气一起变黑）。这个顺序也是景深能正确处理 AO 的前提。
 */
import { Color, Vector2 } from 'three';
import { QUAD_VERT } from './quad.js';

export const CompositeShader = {
  name: 'HomeCompositeShader',
  uniforms: {
    tDiffuse: { value: null as unknown },
    tFog: { value: null as unknown },
    tAO: { value: null as unknown },
    uRes: { value: new Vector2(1, 1) },
    uAOTexel: { value: new Vector2(1 / 640, 1 / 400) },
    uFogTexel: { value: new Vector2(1 / 320, 1 / 200) },
    uAOStrength: { value: 1 },
    uFogOn: { value: 1 },
    /** 空气本身的颜色 */
    uHaze: { value: new Color('#20242e') },
    /** 光束颜色 = 太阳色 */
    uGlowTint: { value: new Color('#d6e6ff') },
    uDepth: { value: null as unknown },
    uNear: { value: 0.1 },
    uFar: { value: 200 },
    uDofOn: { value: 1 },
    uFocus: { value: 6 },
    uAperture: { value: 1.6 },
    uMaxCoC: { value: 7 },
  },
  vertexShader: QUAD_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tFog;
    uniform sampler2D tAO;
    uniform vec2 uRes;
    uniform vec2 uAOTexel;
    uniform vec2 uFogTexel;
    uniform float uAOStrength;
    uniform float uFogOn;
    uniform vec3 uHaze;
    uniform vec3 uGlowTint;
    uniform sampler2D uDepth;
    uniform float uNear;
    uniform float uFar;
    uniform float uDofOn;
    uniform float uFocus;
    uniform float uAperture;
    uniform float uMaxCoC;
    varying vec2 vUv;
    #include <packing>

    void main() {
      vec3 base = texture2D(tDiffuse, vUv).rgb;

      /* 雾：R 是被遮住多少，G 是要加多少光束。
         关掉雾通道时 RT 里还留着上一帧的内容，所以必须在这里乘开关，
         否则按钮点了等于没点。

         雾缓冲是 1/4 分辨率 + 逐像素抖动，放大后颗粒会被抻成 4x4 的方块，
         看着像脏点。这里按雾自己的 texel 做 5 抽样把它抹成柔和渐变——
         光轴本身是低频信号，这一步不会伤到边缘。 */
      vec2 ft = uFogTexel;
      vec2 fg = (
           texture2D(tFog, vUv                        ).rg * 0.36
         + texture2D(tFog, vUv + vec2( ft.x,  ft.y)).rg * 0.16
         + texture2D(tFog, vUv + vec2(-ft.x,  ft.y)).rg * 0.16
         + texture2D(tFog, vUv + vec2( ft.x, -ft.y)).rg * 0.16
         + texture2D(tFog, vUv + vec2(-ft.x, -ft.y)).rg * 0.16
      ) * uFogOn;

      /* 半分辨率 AO 放大后会有阶梯。按 AO 缓冲自己的像素大小取四个对角 + 中心
         做一次模糊：阶梯在 45° 方向最明显，对角采样比十字更有效，而且采样次数
         和原做法一样（5 次），不额外花钱。步长必须用 AO 自己的 texel——
         用主图尺寸只会糊掉半个 AO 像素。 */
      vec2 t = uAOTexel;
      float ao = texture2D(tAO, vUv).r * 0.36
               + texture2D(tAO, vUv + vec2( t.x,  t.y)).r * 0.16
               + texture2D(tAO, vUv + vec2(-t.x,  t.y)).r * 0.16
               + texture2D(tAO, vUv + vec2( t.x, -t.y)).r * 0.16
               + texture2D(tAO, vUv + vec2(-t.x, -t.y)).r * 0.16;

      vec3 composed = base * mix(1.0, ao, uAOStrength);
      composed = composed * (1.0 - fg.r) + uHaze * fg.r + uGlowTint * fg.g;

      /* ---------- 景深 ----------
         真机镜头是"焦点处锐、前后按距离渐糊"。没做这层时，房间像一张透视
         投影图：近处沙发和窗外远景一样锐利，眼睛立刻觉得假。

         弥散圆：|dist - focus| / dist，再乘光圈。除以 dist 是关键——同样的
         失焦量，远处物体在画面上本来就小，模糊半径也该小。
         模糊核用黄金角螺旋铺满圆盘（16 抽样），比十字/方格更不像鬼影。 */
      if (uDofOn > 0.5) {
        float d = texture2D(uDepth, vUv).x;
        float viewZ = -perspectiveDepthToViewZ(d, uNear, uFar);
        float coc = abs(viewZ - uFocus) / max(viewZ, 0.05);
        coc = clamp(coc * uAperture, 0.0, 1.0) * uMaxCoC;

        if (coc > 0.4) {
          vec2 rad = vec2(coc) / max(uRes, vec2(1.0));
          vec3 sum = base;
          float wsum = 1.0;
          /* 黄金角螺旋本身是固定图案：一颗 1~2px 的亮点被这些固定位置采样，
             就摊成一朵"雪花"。给每个像素随机转一个起始角度，
             同样的采样数，图案变成噪点，不再聚成星芒。 */
          float rnd = fract(sin(dot(vUv, vec2(12.9898, 78.233))) * 43758.5453);
          float rot = rnd * 6.2831853;
          /* 采样必须取 LOD 0（原图）：这段在 if (coc > 0.4) 里，是非一致控制流，
             隐式导数不可靠。 */
          for (int i = 0; i < 16; i++) {
            float fi = float(i);
            float ang = fi * 2.39996323 + rot;
            float rr = sqrt((fi + 0.5) / 16.0);
            vec2 off = vec2(cos(ang), sin(ang)) * rr * rad;
            sum += textureLod(tDiffuse, vUv + off, 0.0).rgb;
            wsum += 1.0;
          }
          vec3 blurC = sum / wsum;

          /* 焦外也要有 AO，而且必须是"和弥散圆一样大的那片区域的平均 AO"。
             只让中心那 1 份带 AO 的话，焦外的 AO 会被稀释成 1/17——画面越虚
             转角越淡，表现出来就是"一开景深，AO 就没了"。
             最准的做法是每个抽样各乘各的 AO，但全屏 16 次额外取样太贵；
             AO 本身是低频量，取 4 个方向 + 中心共 5 个平均就够。 */
          vec2 ar = rad * 0.55;
          float aoB = ao
                    + texture2D(tAO, vUv + vec2( cos(rot), sin(rot)) * ar).r
                    + texture2D(tAO, vUv + vec2(-sin(rot), cos(rot)) * ar).r
                    + texture2D(tAO, vUv - vec2( cos(rot), sin(rot)) * ar).r
                    + texture2D(tAO, vUv - vec2(-sin(rot), cos(rot)) * ar).r;
          blurC *= mix(1.0, aoB * 0.2, uAOStrength);

          /* 雾只加一次，不逐抽样算：雾是极低频的量，跟着抽样走十七遍
             只是把同一个雾色平均十七遍，白花钱。 */
          blurC = blurC * (1.0 - fg.r) + uHaze * fg.r + uGlowTint * fg.g;
          /* 按 coc 混合，而不是全量替换：边缘那一圈不至于突然"跳"进模糊 */
          composed = mix(composed, blurC, smoothstep(0.4, 1.6, coc));
        }
      }

      gl_FragColor = vec4(composed, 1.0);
    }
  `,
};
