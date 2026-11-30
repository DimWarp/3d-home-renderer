/**
 * 环境（IBL / 曝光 / 底色）的运行时通道。
 *
 * 与 `setLights` 的分工：灯是"一盏一盏的"，环境是"整个画面的底子"。
 * 这里只写 uniform 级的值 —— `environmentIntensity` / `toneMappingExposure` /
 * `clearColor` / `environmentRotation`：不重建场景、不重建管线、不重编译材质。
 * 所以"时间从清晨拖到黄昏"可以每帧调用，代价是四个数值。
 *
 * **换 preset 不在这条通道**：preset 要重新数学生成等距柱状图、再走一次 PMREM
 * （几毫秒 + 一次纹理上传）。那是 `setScene` 的范畴。这里只告警，不偷偷做 ——
 * 调用者写了 `preset` 就该知道它没生效。
 *
 * 状态存在调用者看不见的 `EnvState` 里，`HomeRenderer.env` 可以读回来：
 * 它是"现在画面底子是什么"的唯一真相，比从 three 对象上反查稳。
 */
import { Color } from 'three';
import type { Warning } from '../ir/normalize.js';

/** 环境底子的当前值（全部是能直接写进 three 的量） */
export interface EnvState {
  /** IBL 强度，0 = 没有环境光（夜里只留灯） */
  intensity: number;
  /** 曝光（toneMappingExposure），1 = 建场景时 IR 给的值 */
  exposure: number;
  /** 环境贴图水平旋转（弧度） */
  rotation: number;
  /** 空场景处的底色 */
  background: string | number;
}

/** 增量修改。字段缺省 = 不改 */
export interface EnvPatch {
  intensity?: number;
  exposure?: number;
  rotation?: number;
  background?: string | number;
}

type WarnFn = (w: Warning) => void;

const push = (warn: WarnFn, code: string, path: string, message: string) =>
  warn({ code, path, message });

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 只认 #rgb / #rgba / #rrggbb / #rrggbbaa 与数字（0xrrggbb）。命名色请自己换成数值 */
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const isColorLike = (v: unknown): v is string | number =>
  isNum(v) || (typeof v === 'string' && HEX.test(v));

const KNOWN = new Set(['intensity', 'exposure', 'rotation', 'background']);

/**
 * 应用一批环境修改。不抛异常：坏值只告警，`state` 一个字段都不动。
 * 返回值是本批产生的 warning（同时透传给调用者的收集器）。
 */
export function applyEnv(state: EnvState, patch: EnvPatch, warn: WarnFn): Warning[] {
  const out: Warning[] = [];
  const emit: WarnFn = (w) => { out.push(w); warn(w); };
  if (!patch || typeof patch !== 'object') return out;

  for (const key of Object.keys(patch)) {
    if (KNOWN.has(key)) continue;
    if (key === 'preset') {
      push(emit, 'ENV_PRESET_NEEDS_SCENE', 'setEnv.preset',
        '换 IBL preset 要重新生成贴图并过一遍 PMREM，请改 IR.env 后 setScene');
    } else {
      push(emit, 'ENV_UNKNOWN_KEY', `setEnv.${key}`,
        `setEnv 不认识 ${key}；环境只有 intensity / exposure / rotation / background`);
    }
  }

  const { intensity, exposure, rotation, background } = patch;

  if (intensity !== undefined) {
    if (!isNum(intensity)) {
      push(emit, 'ENV_BAD_VALUE', 'setEnv.intensity', 'intensity 要数字');
    } else if (intensity < 0) {
      push(emit, 'ENV_CLAMPED', 'setEnv.intensity', '环境强度不能为负，按 0 处理');
      state.intensity = 0;
    } else {
      state.intensity = intensity;
    }
  }

  if (exposure !== undefined) {
    if (!isNum(exposure)) {
      push(emit, 'ENV_BAD_VALUE', 'setEnv.exposure', 'exposure 要数字');
    } else if (exposure < 0) {
      push(emit, 'ENV_CLAMPED', 'setEnv.exposure', '曝光不能为负，按 0（全黑）处理');
      state.exposure = 0;
    } else {
      state.exposure = exposure;
    }
  }

  if (rotation !== undefined) {
    if (!isNum(rotation)) {
      push(emit, 'ENV_BAD_VALUE', 'setEnv.rotation', 'rotation 要数字（弧度）');
    } else {
      state.rotation = rotation;
    }
  }

  if (background !== undefined) {
    if (!isColorLike(background)) {
      push(emit, 'ENV_BAD_VALUE', 'setEnv.background', 'background 要 #rrggbb 或数值颜色');
    } else {
      state.background = background;
    }
  }

  return out;
}

/** 写进 three。调色板是 `Color` 的一个实例，复用以免每帧 new */
export function writeEnv(
  state: Readonly<EnvState>,
  target: {
    scene: { environmentIntensity: number; environmentRotation: { set(x: number, y: number, z: number): void } };
    renderer: { toneMappingExposure: number; setClearColor(color: Color, alpha: number): void };
  },
  scratch: Color,
): void {
  target.scene.environmentIntensity = state.intensity;
  target.scene.environmentRotation.set(0, state.rotation, 0);
  target.renderer.toneMappingExposure = state.exposure;
  target.renderer.setClearColor(scratch.set(state.background), 1);
}
