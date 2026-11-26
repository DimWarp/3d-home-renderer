/**
 * 调色：曝光 / 色温 / 对比 / 抬阴影 / 饱和 / 暗角。
 *
 * 保留参考场景的数值与做法（围绕 0.18 中灰转对比、lift 用 1-luma 加权保住纯黑、
 * 暗角按二次方衰减），因为这些参数是调出来的，重写一遍没有意义。
 */
import type { IUniform } from 'three';

export const GradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uOn: { value: 1 },
    uExposure: { value: 0.93 },
    uContrast: { value: 1.06 },
    uSaturation: { value: 0.95 },
    uTemp: { value: 0.0 },
    uLift: { value: 0.024 },
    uVignette: { value: 0.28 },
  } as Record<string, IUniform>,
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uOn;
    uniform float uExposure;
    uniform float uContrast;
    uniform float uSaturation;
    uniform float uTemp;
    uniform float uLift;
    uniform float uVignette;
    varying vec2 vUv;

    const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

    void main() {
      vec3 col = texture2D(tDiffuse, vUv).rgb;

      if (uOn > 0.5) {
        col *= uExposure;

        // 色温：正数偏暖（提红压蓝），负数偏冷
        col *= vec3(1.0 + uTemp * 0.18, 1.0 + uTemp * 0.02, 1.0 - uTemp * 0.18);

        // 围绕 18% 灰卡转对比：中间调不动，只拉开亮暗两头
        col = (col - 0.18) * uContrast + 0.18;

        // 抬阴影：垫起暗部但保住纯黑
        float l = dot(col, LUMA);
        col += uLift * (1.0 - smoothstep(0.0, 0.55, l));

        // 饱和：往自身亮度插值
        l = dot(col, LUMA);
        col = mix(vec3(l), col, uSaturation);

        // 暗角：二次方衰减，暗部不会被压死
        vec2 q = vUv - 0.5;
        float vig = 1.0 - uVignette * dot(q, q) * 1.5;
        col *= clamp(vig, 0.0, 1.0);

        col = max(col, 0.0);
      }

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};
