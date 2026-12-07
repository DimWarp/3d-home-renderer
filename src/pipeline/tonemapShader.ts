/**
 * 色调映射（可调曲线）：线性 HDR → 显示能用的 0~1。
 *
 * 为什么库要自己写这一趟，而不是直接用 three 的六条内置曲线：
 * 内置曲线的系数**写死在 shader 源码里**，除了曝光没有任何可调项。
 * 想要"把高光压得更狠一点""暗部抬起来一点"，只能改库的源码。
 *
 * 这里用的曲线族就是 ACES 的**拟合式骨架**：
 *
 *     分子 A·x² + B·x + C
 *     ──────────────────── ，外面再套 ACES 的输入/输出色彩矩阵
 *     分母 D·x² + E·x + F
 *
 * 把 A~F 取成下面这组值，输出与 three 的 `ACESFilmicToneMapping` **逐像素一致**
 * （three 用的是同一个 Stephen Hill 拟合，只是换了个写法）：
 *     A=1  B=0.0245786  C=−0.000090537
 *     D=0.983729  E=0.4329510  F=0.238081
 * 所以 `toneMapping:'custom'` 的出厂系数就是 ACES —— 用户拿到的是一条
 * 和 ACES 完全等价的曲线，改哪个数都能看出变化。
 *
 * 改 ABCD… 的效果（调的时候心里有数）：
 * - 抬 C（分子常数）→ 暗部整体发灰（最黑不是 0）
 * - 抬 F（分母常数）→ 整条曲线压暗、肩部更软
 * - 抬 D → 高光提前滚落（早一点"咬住"），画面更平
 * - 抬 B → 中间调提亮
 */
import { Matrix3 } from 'three';
import type { IUniform } from 'three';

export const TonemapShader = {
	name: 'HomeTonemapShader',
	uniforms: {
		tDiffuse: { value: null as unknown },
		/** ACES 拟合式的六个系数（分子 A/B/C，分母 D/E/F） */
		uA: { value: 1.0 },
		uB: { value: 0.0245786 },
		uC: { value: -0.000090537 },
		uD: { value: 0.983729 },
		uE: { value: 0.4329510 },
		uF: { value: 0.238081 },
		/** 曝光。走 renderer.toneMappingExposure，和别的通道同一份 */
		uExposure: { value: 1 },
	} as Record<string, IUniform>,
	/* 矩阵在 shader 里写死：它们属于 ACES 这个**色彩空间变换**，
	   不是"曲线形状"，跟着 A~F 一起调没有意义。 */
	vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
	fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uA, uB, uC, uD, uE, uF;
    uniform float uExposure;
    varying vec2 vUv;

    const mat3 ACES_IN = mat3(
      vec3( 0.59719, 0.07600, 0.02840 ),
      vec3( 0.35458, 0.90834, 0.13383 ),
      vec3( 0.04823, 0.01566, 0.83777 )
    );
    const mat3 ACES_OUT = mat3(
      vec3(  1.60475, -0.10208, -0.00327 ),
      vec3( -0.53108,  1.10813, -0.07276 ),
      vec3( -0.07367, -0.00605,  1.07602 )
    );

    void main() {
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      /* /0.6 也是 ACES 的一部分：three 用同样的缩放，取掉它整体亮度会差一档 */
      c *= uExposure / 0.6;
      c = ACES_IN * c;
      vec3 num = c * (uA * c + uB) + uC;
      vec3 den = c * (uD * c + uE) + uF;
      c = num / max(den, vec3(1e-6));
      c = ACES_OUT * c;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }
  `,
};

/** 矩阵常量导出给测试核对（shader 里那份必须和这里一致） */
export const ACES_MATRICES = {
	input: new Matrix3().set(
		0.59719, 0.35458, 0.04823,
		0.07600, 0.90834, 0.01566,
		0.02840, 0.13383, 0.83777,
	),
	output: new Matrix3().set(
		1.60475, -0.53108, -0.07367,
		-0.10208, 1.10813, -0.00605,
		-0.00327, -0.07276, 1.07602,
	),
};

/** three 的 ACESFilmicToneMapping 用的那组系数（= custom 的出厂值） */
export const ACES_CURVE = {
	a: 1.0, b: 0.0245786, c: -0.000090537,
	d: 0.983729, e: 0.4329510, f: 0.238081,
};
