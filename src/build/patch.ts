/**
 * 低频结构变更：换某个物件的槽位材质、改材质参数、显隐。
 *
 * 为什么单独一条通道：`setScene` 是"换整个场景"，`setTransforms` 是"只写矩阵"，
 * 中间这一层（改材质、点显示/隐藏）既不该重建场景，也不该每帧调用。
 *
 * 材质参数**只写 uniform**，不重建材质、不重编译着色器 —— 这是滑杆能实时拖的前提。
 * 换槽位材质才需要新建一个材质实例，按 (物件, 槽位, 描述符) 缓存，来回切不会重复建。
 *
 * 库不 dispose 被换下来的旧材质：同一个材质可能还被别的物件用着（材质是共享的）。
 * 全部替换物由场景 dispose 统一释放，代价是"试过的组合会占着显存"，编辑会话里可接受。
 */
import type { Mesh, Material } from 'three';
import { normalizeMaterial, DEFAULT_MATERIAL, type Warning } from '../ir/normalize.js';
import type { IRMaterial } from '../ir/types.js';
import { createMaterial } from '../materials/createMaterial.js';
import type { BuiltScene } from './buildScene.js';

/** 材质参数补丁。字段缺省 = 不改；基底没实现的字段忽略并给一条 warning */
export interface MaterialParamsPatch {
  /** 平色（generic 材质的固有色，乘在基底之上） */
  color?: string | number;
  roughness?: number;
  metalness?: number;
  /** 基底三档配色：主色 / 暗部 / 亮部 */
  colors?: readonly (string | number)[];
  /** 一块料多大（米） */
  size?: readonly [number, number];
  /** 基底四个专属参数，含义随基底：橡木是 [环数, 扭曲, 导管比例, 粗糙] */
  params?: readonly number[];
  seed?: number;
  /** 颗粒/凹凸强度（0~1），乘在基底自己的基准量上 */
  bump?: number;
  detailScale?: number;
  detailAmount?: number;
  /** 拼缝层：缝宽（米）/ 缝深（0~1）/ 每块色差 / 整体强度 */
  seam?: number;
  seamDepth?: number;
  seamTint?: number;
  seamAmount?: number;
}

export type PatchOp =
  | { op: 'visible'; id: string; visible: boolean }
  /** 换槽位材质。数组下标对应材质槽；`null` = 库的默认中性材质 */
  | { op: 'materials'; id: string; slots: readonly (IRMaterial | null | undefined)[] }
  | { op: 'materialParams'; id: string; slot: number; params: MaterialParamsPatch };

type WarnFn = (w: Warning) => void;

const push = (warn: WarnFn, code: string, path: string, message: string) =>
  warn({ code, path, message });

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** 一个材质槽对应的材质句柄（只有注入过扩展的材质才有） */
interface Handle {
  uniforms: Record<string, { value: unknown }>;
  base: string | null;
  baseBump: number;
}

function slotsOf(mesh: Mesh): Material[] {
  return Array.isArray(mesh.material) ? mesh.material.slice() : [mesh.material];
}

function writeParams(mat: Material, patchIn: MaterialParamsPatch, path: string, warn: WarnFn): void {
  const std = mat as Material & { color?: { set(v: unknown): void }; roughness?: number; metalness?: number };
  const handle = (mat.userData as { h3d?: Handle }).h3d;

  if (patchIn.color !== undefined && std.color) std.color.set(patchIn.color);
  if (patchIn.metalness !== undefined && std.metalness !== undefined) {
    std.metalness = clamp01(patchIn.metalness);
  }

  if (!handle) {
    /* 没注入扩展 = 纯 PBR 平色材质：只有 color / roughness / metalness 有意义 */
    if (patchIn.roughness !== undefined && std.roughness !== undefined) {
      std.roughness = clamp01(patchIn.roughness);
    }
    const ignored = ['colors', 'size', 'params', 'seed', 'bump', 'detailScale', 'detailAmount',
      'seam', 'seamDepth', 'seamTint', 'seamAmount'].filter((k) => (patchIn as Record<string, unknown>)[k] !== undefined);
    if (ignored.length) {
      push(warn, 'PATCH_PARAM_UNSUPPORTED', path,
        `材质没有程序化基底，忽略 ${ignored.join('/')}（先选一个有基底的材质）`);
    }
    return;
  }

  const u = handle.uniforms as Record<string, { value: any }>;
  const need = (name: string) => {
    if (!u[name]) {
      push(warn, 'PATCH_PARAM_UNSUPPORTED', path, `这个材质没有 ${name}（基底或拼缝层缺失）`);
      return null;
    }
    return u[name]!;
  };

  if (patchIn.roughness !== undefined) {
    /* 有基底时粗糙度由基底给（uP.w），写材质自己的 roughness 不起作用 */
    const p = need('uP');
    if (p) p.value.w = clamp01(patchIn.roughness);
  }
  if (patchIn.colors?.length) {
    for (let i = 0; i < Math.min(3, patchIn.colors.length); i++) {
      const slot = need(`uC${i}`);
      if (slot) slot.value.set(patchIn.colors[i]);
    }
  }
  if (patchIn.size) {
    const slot = need('uSize');
    if (slot) {
      slot.value.x = Math.max(1e-4, patchIn.size[0]);
      slot.value.y = Math.max(1e-4, patchIn.size[1]);
    }
  }
  if (patchIn.params?.length) {
    const slot = need('uP');
    if (slot) {
      const keys = ['x', 'y', 'z', 'w'] as const;
      for (let i = 0; i < Math.min(4, patchIn.params.length); i++) {
        const v = patchIn.params[i];
        if (typeof v === 'number' && Number.isFinite(v)) slot.value[keys[i]!] = v;
      }
    }
  }
  if (patchIn.seed !== undefined) {
    const slot = need('uSeed');
    if (slot) slot.value = patchIn.seed;
  }
  if (patchIn.bump !== undefined) {
    const slot = need('uBump');
    if (slot) slot.value = handle.baseBump * clamp01(patchIn.bump);
  }
  if (patchIn.detailScale !== undefined) {
    const slot = need('uDetScale');
    if (slot) slot.value = Math.max(0, patchIn.detailScale);
  }
  if (patchIn.detailAmount !== undefined) {
    const slot = need('uDetAmount');
    if (slot) slot.value = Math.max(0, patchIn.detailAmount);
  }
  if (patchIn.seam !== undefined) {
    const slot = need('uPatP');
    if (slot) slot.value.z = Math.max(0, patchIn.seam);
  }
  if (patchIn.seamDepth !== undefined) {
    const slot = need('uPatP');
    if (slot) slot.value.w = clamp01(patchIn.seamDepth);
  }
  if (patchIn.seamTint !== undefined) {
    const slot = need('uPatTint');
    if (slot) slot.value = clamp01(patchIn.seamTint);
  }
  if (patchIn.seamAmount !== undefined) {
    const slot = need('uPatAmt');
    if (slot) slot.value = clamp01(patchIn.seamAmount);
  }
}

/**
 * 应用一批补丁。坏 id / 不认识的 op 只写 warning，不抛异常
 * —— 调用者可能拿着上一帧的 id（物件刚被替换掉）。
 */
export function applyPatch(built: BuiltScene | null, ops: readonly PatchOp[], warn: WarnFn): Warning[] {
  const out: Warning[] = [];
  const emit: WarnFn = (w) => { out.push(w); warn(w); };
  if (!built || !ops?.length) return out;

  for (const op of ops) {
    if (!op || typeof op !== 'object') {
      push(emit, 'PATCH_BAD_OP', 'patch', '补丁项不是对象');
      continue;
    }
    const mesh = typeof op.id === 'string' ? built.objects.get(op.id) : undefined;
    if (!mesh) {
      push(emit, 'PATCH_UNKNOWN_ID', `patch.${(op as { id?: string }).id ?? '?'}`, '未知物件');
      continue;
    }
    const path = `patch.${op.id}`;

    switch (op.op) {
      case 'visible':
        mesh.visible = op.visible !== false;
        break;

      case 'materials': {
        const current = slotsOf(mesh);
        const next = current.slice();
        const uv = built.uvByItem.get(op.id) ?? [1, 1];
        let changed = false;
        for (let i = 0; i < Math.min(op.slots.length, next.length); i++) {
          const raw = op.slots[i];
          if (raw === undefined) continue;          // undefined = 这个槽不动
          const desc = raw === null
            ? DEFAULT_MATERIAL('__default')
            : normalizeMaterial(raw, `${op.id}.slot${i}`, (code, p, message) => emit({ code, path: p, message }));
          if (raw != null && !desc) continue;      // 描述符坏了：保留原材质
          const key = `${op.id}#${i}#${JSON.stringify(desc)}`;
          let mat = built.patchMats.get(key);
          if (!mat) {
            mat = createMaterial(desc!, uv as [number, number], built.textures);
            built.patchMats.set(key, mat);
          }
          if (next[i] !== mat) {
            next[i] = mat;
            changed = true;
          }
        }
        if (changed) mesh.material = next.length === 1 ? next[0]! : next;
        break;
      }

      case 'materialParams': {
        const slot = Number.isInteger(op.slot) ? op.slot : 0;
        const mats = slotsOf(mesh);
        const mat = mats[slot];
        if (!mat) {
          push(emit, 'PATCH_BAD_SLOT', `${path}.slot${slot}`, `物件只有 ${mats.length} 个材质槽`);
          break;
        }
        writeParams(mat, op.params ?? {}, `${path}.slot${slot}`, emit);
        break;
      }

      default:
        push(emit, 'PATCH_BAD_OP', path, `不认识的 op：${(op as { op?: string }).op ?? '?'}`);
    }
  }
  return out;
}
