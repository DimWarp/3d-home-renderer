/**
 * 灯的运行时通道：改强度 / 颜色 / 位置 / 朝向 / 锥角。**只写 three 的灯对象**。
 *
 * 为什么不提供"灯列表"：three 把灯的数量与类型编译进 shader 的
 * `NUM_*_LIGHTS` / `NUM_*_SHADOWS`，增删一盏灯等于全场景重编译（200ms+）。
 * 所以槽位在 `setScene` 时定死，之后只改数值。
 *
 * **关灯的正确写法是 `intensity: 0`**（IR 声明阶段也一样）：
 * `visible = false` 会把灯从光照列表里剔除，效果和"少一盏灯"完全一样，同样重编译。
 * 卡在 0 的灯还顺带把阴影贴图冻住 —— 零强度灯不需要影子，但每帧画一遍是纯浪费。
 *
 * 这里不认识"灯具"： lamp 的模型、光晕（材质自发光）、光的位置是三件独立的事，
 * 由调用者在同一次操作里各自发一条。库不猜"哪盏灯属于哪个桌子上的台灯"。
 */
import {
  Color, DirectionalLight, PointLight, SpotLight, Vector3,
} from 'three';
import { directionFromAngles, type BuiltLight, type BuiltScene } from './buildScene.js';
import type { Warning } from '../ir/normalize.js';

/** 单个灯槽的增量修改。字段缺省 = 不改 */
export interface LightSlotPatch {
  /** `IR.lights.slots` 的下标 */
  slot: number;
  /** 0 = 关掉这盏灯（槽位仍在，开回来只改一个 uniform） */
  intensity?: number;
  color?: string | number;
  /** sun：方位角/仰角（度）。方向改了，太阳的位置会跟着重算 */
  dir?: [number, number];
  /** point / spot / area：世界坐标（米，Y-up） */
  pos?: [number, number, number];
  /** spot：照射目标点 */
  target?: [number, number, number];
  distance?: number;
  decay?: number;
  /** spot：锥角（弧度，上限 π/2） */
  angle?: number;
  /** spot：半影 0~1 */
  penumbra?: number;
}

export interface LightsPatch {
  slots?: readonly LightSlotPatch[];
  /** 太阳的位置中心（`dir` 绕它转）；不影响聚光灯 */
  shadowFocus?: [number, number, number] | null;
}

type WarnFn = (w: Warning) => void;

const push = (warn: WarnFn, code: string, path: string, message: string) =>
  warn({ code, path, message });

/** 类型与投影不可运行时改：说清楚原因，别让调用者以为是参数写错了 */
const FIXED_FIELDS = new Set(['type', 'shadow', 'visible', 'castShadow']);

/** 每种类型认哪些字段。写错了给"这个类型没有这项"，而不是静默忽略。
    也是 `describe().lights[].fields` 的来源：UI 不该自己抄第二份表。 */
export const LIGHT_FIELDS: Record<BuiltLight['type'], ReadonlySet<string>> = {
  sun: new Set(['intensity', 'color', 'dir']),
  spot: new Set(['intensity', 'color', 'pos', 'target', 'distance', 'decay', 'angle', 'penumbra']),
  point: new Set(['intensity', 'color', 'pos', 'distance', 'decay']),
  area: new Set(['intensity', 'color', 'pos']),
  hemi: new Set(['intensity', 'color']),
};

/** 老名字，内部还在用 */
const FIELDS = LIGHT_FIELDS;

/**
 * 可编辑字段的范围（给 UI 生成滑杆）。**角度用弧度**，与 `LightSlotPatch.angle` 同口径；
 * 面板要显示成度数自己乘 180/π，别在这个表里换单位。
 */
export const LIGHT_RANGES = {
  intensity: [0, 40, 0.01],
  distance: [0, 40, 0.1],
  decay: [0, 4, 0.01],
  angle: [0.05, Math.PI / 2, 0.005],
  penumbra: [0, 1, 0.01],
} as const;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec3 = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every(isNum);
const isVec2 = (v: unknown): v is [number, number] =>
  Array.isArray(v) && v.length === 2 && v.every(isNum);

/**
 * 应用一批灯的增量修改。
 *
 * 不抛异常：调用者可能拿着上一轮的槽号（场景刚换过），未知槽位只写 warning。
 * 返回本批产生的 warning；顺带把 `built.shadowDirty` 置位（由 HomeRenderer 消费）。
 */
export function applyLights(built: BuiltScene | null, patch: LightsPatch, warn: WarnFn): Warning[] {
  const out: Warning[] = [];
  const emit: WarnFn = (w) => { out.push(w); warn(w); };
  if (!built || !patch || typeof patch !== 'object') return out;

  for (const key of Object.keys(patch)) {
    if (key !== 'slots' && key !== 'shadowFocus') {
      push(emit, 'LIGHTS_UNKNOWN_KEY', `setLights.${key}`,
        `setLights 不认识 ${key}；环境参数在 IR.env / setRender 里（换 preset 走 setRender）`);
    }
  }

  const focus = patch.shadowFocus;
  if (focus !== undefined) {
    if (focus === null) {
      built.shadowFocus.set(0, 1, 0);
    } else if (isVec3(focus)) {
      built.shadowFocus.set(focus[0], focus[1], focus[2]);
    } else {
      push(emit, 'LIGHT_BAD_VALUE', 'setLights.shadowFocus', 'shadowFocus 要 [x, y, z] 三个数字');
    }
    /* 太阳挂在 shadowFocus 上：中心挪了，灯也得跟着挪，否则方向会变 */
    for (const entry of built.lights) {
      if (entry?.type === 'sun') placeSun(entry, built);
    }
  }

  const slots = patch.slots;
  if (slots !== undefined && !Array.isArray(slots)) {
    push(emit, 'LIGHT_BAD_VALUE', 'setLights.slots', 'slots 要是数组');
    return out;
  }
  if (!slots?.length) return out;

  for (const p of slots) {
    const path = `setLights.slots.${p && typeof p.slot === 'number' ? p.slot : '?'}`;
    if (!p || typeof p !== 'object' || !isNum(p.slot) || !Number.isInteger(p.slot)) {
      push(emit, 'LIGHT_BAD_SLOT', path, '灯槽项缺整数 slot');
      continue;
    }
    const entry = built.lights[p.slot];
    if (!entry) {
      push(emit, 'LIGHT_SLOT_EMPTY', path,
        `槽位 ${p.slot} ${built.lights.length > p.slot ? '是空的' : `超出范围（共 ${built.lights.length} 个）`}`);
      continue;
    }

    for (const key of Object.keys(p)) {
      if (key === 'slot') continue;
      if (FIXED_FIELDS.has(key)) {
        push(emit, 'LIGHT_FIXED_AT_SCENE', `${path}.${key}`,
          '灯的类型与投影在 setScene 时定死（改它会全场景重编译）；关灯请用 intensity: 0');
        continue;
      }
      if (!FIELDS[entry.type].has(key)) {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.${key}`,
          `${entry.type} 灯没有 ${key} 这一项`);
      }
    }

    const light = entry.light;
    let moved = false;

    if (p.intensity !== undefined) {
      if (!isNum(p.intensity)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.intensity`, 'intensity 要数字');
      } else {
        const v = Math.max(0, p.intensity);
        if (v !== p.intensity) push(emit, 'LIGHT_CLAMPED', `${path}.intensity`, '强度不能为负，按 0 处理');
        writeIntensity(entry, v, built);
      }
    }

    if (p.color !== undefined) {
      const target = light as { color?: Color };
      if (!target.color) {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.color`, `${entry.type} 灯没有单一颜色`);
      } else {
        target.color.set(p.color);
        if (entry.type === 'sun' && built.sun) built.sun.color.copy(target.color);
      }
    }

    if (p.dir !== undefined) {
      if (entry.type !== 'sun') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.dir`, '只有 sun 用 dir（方位角/仰角），其它灯给 pos/target');
      } else if (!isVec2(p.dir)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.dir`, 'dir 要 [方位角, 仰角]（度）');
      } else {
        entry.dir = directionFromAngles(p.dir[0], p.dir[1]);
        placeSun(entry, built);
      }
    }

    if (p.pos !== undefined) {
      if (entry.type === 'sun' || entry.type === 'hemi') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.pos`, `${entry.type} 灯没有位置（它照整场）`);
      } else if (!isVec3(p.pos)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.pos`, 'pos 要 [x, y, z]');
      } else {
        (light as PointLight).position.set(p.pos[0], p.pos[1], p.pos[2]);
        moved = true;
      }
    }

    if (p.target !== undefined) {
      if (entry.type !== 'spot') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.target`, '只有 spot 有照射目标点');
      } else if (!isVec3(p.target)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.target`, 'target 要 [x, y, z]');
      } else {
        (light as SpotLight).target.position.set(p.target[0], p.target[1], p.target[2]);
        (light as SpotLight).target.updateMatrixWorld();
        moved = true;
      }
    }

    if (p.distance !== undefined) {
      if (entry.type !== 'spot' && entry.type !== 'point') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.distance`, `${entry.type} 灯没有 distance（0 = 无限远）`);
      } else if (!isNum(p.distance)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.distance`, 'distance 要数字');
      } else {
        (light as PointLight).distance = Math.max(0, p.distance);
      }
    }

    if (p.decay !== undefined) {
      if (entry.type !== 'spot' && entry.type !== 'point') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.decay`, `${entry.type} 灯没有 decay`);
      } else if (!isNum(p.decay)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.decay`, 'decay 要数字');
      } else {
        (light as PointLight).decay = Math.max(0, p.decay);
      }
    }

    if (p.angle !== undefined) {
      if (entry.type !== 'spot') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.angle`, '只有 spot 有锥角');
      } else if (!isNum(p.angle) || p.angle <= 0) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.angle`, 'angle 要正数（弧度）');
      } else {
        const max = Math.PI / 2;
        const v = Math.min(max, p.angle);
        if (v !== p.angle) push(emit, 'LIGHT_CLAMPED', `${path}.angle`, '锥角上限 π/2');
        (light as SpotLight).angle = v;
      }
    }

    if (p.penumbra !== undefined) {
      if (entry.type !== 'spot') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.penumbra`, '只有 spot 有半影');
      } else if (!isNum(p.penumbra)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.penumbra`, 'penumbra 要数字');
      } else {
        (light as SpotLight).penumbra = Math.min(1, Math.max(0, p.penumbra));
      }
    }

    if (moved) markShadowDirty(entry, built);
  }

  return out;
}

/** 强度可以到 0：0 = 关着的灯。关着的灯把阴影贴图冻住，开灯时再解冻并要求重画一次 */
function writeIntensity(entry: BuiltLight, value: number, built: BuiltScene): void {
  const light = entry.light as DirectionalLight & SpotLight;
  const wasOff = light.intensity <= 0;
  light.intensity = value;
  if (entry.type === 'sun' && built.sun) built.sun.intensity = value;

  const shadow = (light as { shadow?: { autoUpdate: boolean; needsUpdate: boolean } }).shadow;
  if (!shadow) return;
  if (value <= 0) {
    shadow.autoUpdate = false;
    shadow.needsUpdate = false;
  } else if (wasOff) {
    /* 从关到开：影子必须重画一次 —— 关着的时候没人更新它，现在里面是旧内容 */
    shadow.autoUpdate = true;
    shadow.needsUpdate = true;
    built.shadowDirty = true;
  }
}

/** 太阳的位置：方向变了就沿新方向重摆，但**距离保持现状**。
 *
 * 为什么不能用固定距离（比如建场景时的 60）：`setScene` 之后 `fitShadowToScene`
 * 已按场景尺寸把灯收到 `中心 + 方向 × radius×2` 处，near/far 也按这个距离配好
 * （far = radius×4 ≈ 2×距离）。运行时若按 60 重摆，场景就落到阴影相机的 far
 * 平面之外 —— 采样落在 [0,1] 之外按"无遮挡"算，**影子整体消失**。
 * 环境时间滑轨第一次 `setLights({dir})` 就踩中了这个坑：画面一切正常，就是没影子。
 */
function placeSun(entry: BuiltLight, built: BuiltScene): void {
  const light = entry.light as DirectionalLight;
  const dir = entry.dir ?? new Vector3(0, 1, 0);
  const dist = light.position.distanceTo(light.target.position) || 60;
  light.position.copy(built.shadowFocus).addScaledVector(dir, dist);
  light.target.position.copy(built.shadowFocus);
  light.target.updateMatrixWorld();
  if (built.sun) built.sun.dir.copy(dir);
  markShadowDirty(entry, built);
}

/** 位置/方向变了：阴影相机即使尺寸不变，内容也过期了 */
function markShadowDirty(entry: BuiltLight, built: BuiltScene): void {
  const shadow = (entry.light as { shadow?: { needsUpdate: boolean; autoUpdate: boolean } }).shadow;
  if (shadow && shadow.autoUpdate !== false) shadow.needsUpdate = true;
  built.shadowDirty = true;
}
