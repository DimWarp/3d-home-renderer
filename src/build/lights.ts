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
  Color, DirectionalLight, PointLight, RectAreaLight, SpotLight, Vector3,
} from 'three';
import {
  areaQuaternion, directionFromAngles, spotDirection, spotQuaternion,
  type BuiltLight, type BuiltScene,
} from './buildScene.js';
import type { Warning } from '../ir/normalize.js';

/** 单个灯槽的增量修改。字段缺省 = 不改 */
export interface LightSlotPatch {
  /**
   * IR 里的稳定 id。**给了就优先按 id 找**，找不到才退回 `slot` 下标。
   *
   * 为什么两种都要：id 才是不怕"中间插了一盏灯"的寻址方式，但老调用者手里
   * 只有下标。两个都给且互相矛盾时，以 id 为准（id 是调用者的意图，下标可能已经漂了）。
   */
  id?: string;
  /** `IR.lights.slots` 的下标 */
  slot?: number;
  /** 0 = 关掉这盏灯（槽位仍在，开回来只改一个 uniform） */
  intensity?: number;
  color?: string | number;
  /** sun：方位角/仰角（度）。方向改了，太阳的位置会跟着重算 */
  dir?: [number, number];
  /** point / spot / area：世界坐标（米，Z-up） */
  pos?: [number, number, number];
  /**
   * 朝向（弧度）。spot = [rx, ry]（局部 -Z 转向，无 Z 滚转），
   * area = [rx, ry, rz]（三轴，欧拉 YXZ）。spot 的 target 由它派生，不再是控制手柄。
   */
  rot?: [number, number] | [number, number, number];
  /** area：宽高（米） */
  size?: [number, number];
  distance?: number;
  decay?: number;
  /** spot：锥角（弧度，上限 π/2） */
  angle?: number;
  /** spot：半影 0~1 */
  penumbra?: number;
  /** sun / spot / point：这盏灯要不要投影子（逐灯开关，等价于 IR 里的 `shadow`） */
  shadow?: boolean;
}

export interface LightsPatch {
  slots?: readonly LightSlotPatch[];
  /** 太阳的位置中心（`dir` 绕它转）；不影响聚光灯 */
  shadowFocus?: [number, number, number] | null;
}

type WarnFn = (w: Warning) => void;

const push = (warn: WarnFn, code: string, path: string, message: string) =>
  warn({ code, path, message });

/** 类型不可运行时改；`castShadow` 是 three 的原始字段，统一走 `shadow` */
const FIXED_FIELDS = new Set(['type', 'visible', 'castShadow']);

/** 每种类型认哪些字段。写错了给"这个类型没有这项"，而不是静默忽略。
    也是 `describe().lights[].fields` 的来源：UI 不该自己抄第二份表。

    `shadow` 只有 sun/spot/point 有：点光阴影是 cube map（6 遍），area/hemi 在 three 里
    根本不投影。打开代价是每盏多一趟全场景深度渲染（点光 6 趟），没有全局预算替用户做选择。 */
export const LIGHT_FIELDS: Record<BuiltLight['type'], ReadonlySet<string>> = {
  sun: new Set(['intensity', 'color', 'dir', 'shadow']),
  spot: new Set(['intensity', 'color', 'pos', 'rot', 'distance', 'decay', 'angle', 'penumbra', 'shadow']),
  point: new Set(['intensity', 'color', 'pos', 'distance', 'decay', 'shadow']),
  area: new Set(['intensity', 'color', 'pos', 'size', 'rot']),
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
  /** 面光宽高（米）：0 不是合法矩形 */
  size: [0.05, 20, 0.05],
  /** 旋转量（弧度）：编辑器按度数显示，Z-up 无滚转的聚光只给前两项 */
  rot: [-Math.PI, Math.PI, Math.PI / 180],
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
      built.shadowFocus.set(0, 0, 1);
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
    const path = `setLights.slots.${p && typeof p === 'object' && typeof p.id === 'string'
      ? p.id : (p && typeof p.slot === 'number' ? p.slot : '?')}`;
    if (!p || typeof p !== 'object') {
      push(emit, 'LIGHT_BAD_SLOT', path, '灯槽项要是对象（给 id 或 slot）');
      continue;
    }
    const hasId = typeof p.id === 'string' && p.id.length > 0;
    const hasSlot = isNum(p.slot) && Number.isInteger(p.slot);
    if (!hasId && !hasSlot) {
      push(emit, 'LIGHT_BAD_SLOT', path, '灯槽项缺 id 或整数 slot');
      continue;
    }
    /* 按 id 找优先：调用者拿的是"哪一盏灯"，下标只是它的位置，随时可能变 */
    let index = -1;
    if (hasId) {
      index = built.lights.findIndex((e) => e !== null && e.id === (p.id as string));
      if (index < 0) {
        /* id 找不到就直接失败，**不退回下标** —— 那样会改到另一盏灯上，
           比"什么都没发生"严重得多（调用者拿的是旧场景的 id）。 */
        push(emit, 'LIGHT_ID_UNKNOWN', path,
          `没有 id 为 "${p.id}" 的灯（换了场景？这份 id 来自上一轮的 setScene）`);
        continue;
      }
    } else {
      index = p.slot as number;
    }
    const entry = built.lights[index];
    if (!entry) {
      push(emit, 'LIGHT_SLOT_EMPTY', path,
        `槽位 ${index} ${built.lights.length > index ? '是空的' : `超出范围（共 ${built.lights.length} 个）`}`);
      continue;
    }

    for (const key of Object.keys(p)) {
      if (key === 'slot' || key === 'id') continue;
      if (FIXED_FIELDS.has(key)) {
        push(emit, 'LIGHT_FIXED_AT_SCENE', `${path}.${key}`,
          '灯的类型在 setScene 时定死（改它会全场景重编译）；投影走 shadow，关灯用 intensity: 0');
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
        /* 聚光挪位置时把派生 target 一起挪：方向只由 rot 决定，拖灯不该顺手改朝向 */
        const dir = entry.type === 'spot'
          ? new Vector3(0, 0, -1).applyQuaternion(light.quaternion)
          : null;
        (light as PointLight).position.set(p.pos[0], p.pos[1], p.pos[2]);
        if (dir) {
          (light as SpotLight).target.position.set(
            p.pos[0] + dir.x, p.pos[1] + dir.y, p.pos[2] + dir.z,
          );
          (light as SpotLight).target.updateMatrixWorld();
        }
        moved = true;
      }
    }

    if (p.rot !== undefined) {
      if (entry.type !== 'spot' && entry.type !== 'area') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.rot`, '只有 spot / area 有旋转角度');
      } else if (entry.type === 'spot' && !isVec2(p.rot)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.rot`, 'spot 的 rot 要 [rx, ry]（弧度，没有 Z）');
      } else if (entry.type === 'area' && !isVec3(p.rot)) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.rot`, 'area 的 rot 要 [rx, ry, rz]（弧度）');
      } else if (entry.type === 'spot') {
        const r = p.rot as [number, number];
        light.quaternion.copy(spotQuaternion(r));
        const dir = spotDirection(r);
        const sl = light as SpotLight;
        sl.target.position.set(sl.position.x + dir.x, sl.position.y + dir.y, sl.position.z + dir.z);
        sl.target.updateMatrixWorld();
        moved = true;
      } else {
        light.quaternion.copy(areaQuaternion(p.rot as [number, number, number]));
      }
    }

    if (p.size !== undefined) {
      if (entry.type !== 'area') {
        push(emit, 'LIGHT_FIELD_UNSUPPORTED', `${path}.size`, '只有 area 有宽高');
      } else if (!isVec2(p.size) || p.size[0] <= 0 || p.size[1] <= 0) {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.size`, 'size 要两个正数（米）');
      } else {
        const sl = light as RectAreaLight;
        sl.width = p.size[0];
        sl.height = p.size[1];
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

    if (p.shadow !== undefined) {
      if (entry.type !== 'sun' && entry.type !== 'spot' && entry.type !== 'point') {
        /* 上面的字段白名单已经给了 LIGHT_FIELD_UNSUPPORTED，这里不重复报一条 */
      } else if (typeof p.shadow !== 'boolean') {
        push(emit, 'LIGHT_BAD_VALUE', `${path}.shadow`, 'shadow 要 true / false');
      } else {
        /* 改 castShadow 会改 shader 的 NUM_*_SHADOWS —— 但 three 是在渲染时按
           light.castShadow 收集阴影灯并重编译，不是 setScene 时定死。
           这里同步三处：three 灯对象、BuiltLight 的镜像、userData 的"投影意愿"
           （setRender 的 #applyQuality 会按它重贴尺寸，不能让它把开关改回去）。 */
        const shadowLight = light as DirectionalLight & SpotLight;
        entry.shadow = p.shadow;
        shadowLight.userData.h3dShadowWanted = p.shadow;
        shadowLight.castShadow = p.shadow;
        const sm = shadowLight.shadow;
        if (sm) {
          /* 关灯时贴图本来就该冻住：强度为 0 的灯不需要影子 */
          sm.autoUpdate = p.shadow && shadowLight.intensity > 0;
          sm.needsUpdate = sm.autoUpdate;
        }
        built.shadowDirty = true;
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
  const dir = entry.dir ?? new Vector3(0, 0, 1);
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
