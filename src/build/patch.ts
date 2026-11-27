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
import {
  Color, InstancedBufferAttribute, Matrix4, Mesh,
  type InstancedMesh, type Material, type MeshStandardMaterial,
} from 'three';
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
  /**
   * 自发光（灯泡 / 灯罩 / 电视画面）。只写 `emissive` 与 `emissiveIntensity` 两个 uniform，
   * **不重编译**：three 的 `totalEmissiveRadiance` 一直都在，从黑改到亮只是把数值抬起来。
   * 强度可以大于 1（管线中间缓冲是 HalfFloat，辉光拿得到真实高光）。
   */
  emissive?: { color?: string | number; intensity?: number };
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

/** 逐实例参数覆盖。**整件**生效（不是单槽）—— 一个实例只有一个颜色/粗糙度/金属度 */
export interface OverrideParams {
  color?: string | number;
  roughness?: number;
  metalness?: number;
}

/** 只影响这三项的补丁可以走逐实例属性，不用拆组 */
const OVERRIDE_KEYS = new Set(['color', 'roughness', 'metalness']);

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
  const std = mat as Material & {
    color?: { set(v: unknown): void }; roughness?: number; metalness?: number;
    emissive?: { set(v: unknown): void }; emissiveIntensity?: number;
  };
  const handle = (mat.userData as { h3d?: Handle }).h3d;

  if (patchIn.color !== undefined && std.color) std.color.set(patchIn.color);
  if (patchIn.metalness !== undefined && std.metalness !== undefined) {
    std.metalness = clamp01(patchIn.metalness);
  }
  /* 自发光对基底与平色材质都成立：它走的是 three 的 emissive uniform，
     与基底注进去的那段 shader（改 diffuse / roughness）互不干扰 */
  if (patchIn.emissive !== undefined) {
    if (!std.emissive) {
      push(warn, 'PATCH_PARAM_UNSUPPORTED', `${path}.emissive`, '这个材质没有自发光通道');
    } else {
      if (patchIn.emissive.color !== undefined) std.emissive.set(patchIn.emissive.color);
      if (patchIn.emissive.intensity !== undefined) {
        if (typeof patchIn.emissive.intensity !== 'number' || !Number.isFinite(patchIn.emissive.intensity)) {
          push(warn, 'PATCH_BAD_VALUE', `${path}.emissive.intensity`, 'emissive.intensity 要数字');
        } else {
          std.emissiveIntensity = Math.max(0, patchIn.emissive.intensity);
        }
      }
    }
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
 * 把一件从实例组里摘出来，变成独立 Mesh。
 *
 * 为什么需要：实例组的材质与可见性是**整组共用**的，组内既没法单独改材质参数，
 * 也没法单独隐藏。所以遇到"只影响这一件"的补丁，先摘出来再照常处理。
 *
 * 摘除只动 count 与 instanceMatrix：拿组内最后一个实例补到空位，然后把 count 减一
 * —— 不重建 Mesh、不重新分配缓冲。组空了就把这个 InstancedMesh 从场景里摘掉。
 *
 * 代价：这一件从此不进组，draw call +1 且不会自己回去（要回去只能 setScene 重建）。
 */
function detach(built: BuiltScene, id: string): Mesh | null {
  const handle = built.items.get(id);
  if (!handle) return null;
  if (!handle.group) return handle.mesh as Mesh;

  const inst = handle.mesh as InstancedMesh;
  const group = handle.group;
  const m = new Matrix4();
  inst.getMatrixAt(handle.instance, m);

  const last = inst.count - 1;
  if (handle.instance !== last) {
    /* 补位：把最后一个实例搬到空位，并同步它自己的句柄 */
    const movedMatrix = new Matrix4();
    inst.getMatrixAt(last, movedMatrix);
    inst.setMatrixAt(handle.instance, movedMatrix);
    const movedId = group.owners[last]!;
    group.owners[handle.instance] = movedId;
    const moved = built.items.get(movedId);
    if (moved) moved.instance = handle.instance;
  }
  group.owners.pop();
  inst.count = last;
  inst.instanceMatrix.needsUpdate = true;

  const material = inst.material as Material | Material[];
  const mesh = new Mesh(inst.geometry, Array.isArray(material) ? [...material] : material);
  mesh.name = id;
  mesh.matrixAutoUpdate = false;
  mesh.matrix.copy(m);
  mesh.matrixWorldNeedsUpdate = true;
  mesh.castShadow = inst.castShadow;
  mesh.receiveShadow = inst.receiveShadow;
  mesh.visible = true;
  built.root.add(mesh);
  built.objects.set(id, mesh);
  /* 拆组后的材质必须是这一件独占的，否则 materialParams 会顺着共享材质污染同组其他件。
     所以这里按物件自己的槽位描述符重建一套 —— 并保留拆组前的逐实例颜色/粗糙度。 */
  const own = built.makePrivateMaterials(id);
  if (own) mesh.material = own.length === 1 ? own[0]! : own;
  built.items.set(id, {
    ...handle,
    mesh,
    instance: -1,
    group: null,
    privateMats: true,
  });
  built.counters.meshes++;
  built.counters.instances--;

  if (inst.count === 0) {
    built.root.remove(inst);
    inst.dispose();
    built.counters.meshes--;
    const i = built.groups.indexOf(group);
    if (i >= 0) built.groups.splice(i, 1);
  }
  return mesh;
}

/**
 * 逐实例参数覆盖（M3-4）：写 `instanceColor` 与 `aSurf`，**不拆组、不重建、不重编译**。
 *
 * 前提是这一件在"快路组"里（组内材质已中性化）。不在快路里就走"独立化"：
 * 先从组里摘出来，再给它一套独占材质 —— 因为组内材质是共用的，
 * 直接改它会把同组其他件一起改掉。
 */
export function applyOverrides(
  built: BuiltScene | null,
  list: readonly { id: string; params?: OverrideParams }[],
  warn: WarnFn,
): Warning[] {
  const out: Warning[] = [];
  const emit: WarnFn = (w) => { out.push(w); warn(w); };
  if (!built || !list?.length) return out;

  for (const o of list) {
    if (!o || typeof o.id !== 'string') {
      push(emit, 'OVERRIDE_BAD_ID', 'setOverrides', '覆盖项缺 id');
      continue;
    }
    const handle = built.items.get(o.id);
    if (!handle) {
      push(emit, 'OVERRIDE_UNKNOWN_ID', `setOverrides.${o.id}`, '未知物件');
      continue;
    }
    const p = o.params ?? {};
    const color = p.color !== undefined ? new Color(p.color) : null;
    const rough = typeof p.roughness === 'number' ? clamp01(p.roughness) : null;
    const metal = typeof p.metalness === 'number' ? clamp01(p.metalness) : null;

    const f = handle.group?.fast;
    const canFast = !!f
      && (!color || f.color)
      && (rough === null || f.roughness)
      && (metal === null || f.metalness);
    if (canFast && f) {
      const inst = handle.mesh as InstancedMesh;
      const i = handle.instance;
      if (color) {
        inst.setColorAt(i, color);
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      }
      if (rough !== null || metal !== null) {
        const surf = inst.geometry.getAttribute('aSurf') as InstancedBufferAttribute;
        if (rough !== null) surf.setX(i, rough);
        if (metal !== null) surf.setY(i, metal);
        surf.needsUpdate = true;
      }
      continue;
    }

    /* 慢路径：这一件的材质必须独占。还在组里就先摘出来 */
    const mesh = handle.group ? detach(built, o.id) : (handle.mesh as Mesh);
    if (!mesh) continue;
    let h = built.items.get(o.id)!;
    if (!h.privateMats) {
      const own = built.makePrivateMaterials(o.id);
      if (own) {
        mesh.material = own.length === 1 ? own[0]! : own;
        h = { ...h, privateMats: true };
        built.items.set(o.id, h);
      }
    }
    for (const m of slotsOf(mesh)) {
      const std = m as MeshStandardMaterial;
      if (color) std.color.copy(color);
      if (rough !== null) std.roughness = rough;
      if (metal !== null) std.metalness = metal;
    }
  }
  return out;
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
    const handle = typeof op.id === 'string' ? built.items.get(op.id) : undefined;
    if (!handle) {
      push(emit, 'PATCH_UNKNOWN_ID', `patch.${(op as { id?: string }).id ?? '?'}`, '未知物件');
      continue;
    }
    const path = `patch.${op.id}`;

    /* 快路：只改颜色/粗糙度/金属度，且这件在"快路组"里 → 写逐实例属性，不拆组。
       这是滑杆能实时拖、又不把实例组拆散的关键。 */
    if (op.op === 'materialParams' && handle.group) {
      const p = op.params ?? {};
      const keys = (Object.keys(p) as (keyof typeof p)[]).filter((k) => p[k] !== undefined);
      const f = handle.group.fast;
      if (keys.length
        && keys.every((k) => OVERRIDE_KEYS.has(k))
        && keys.every((k) => f[k as keyof typeof f] === true)) {
        applyOverrides(built, [{
          id: op.id,
          params: { color: p.color, roughness: p.roughness, metalness: p.metalness },
        }], emit);
        continue;
      }
    }

    /* 其它补丁都只影响"这一件"，而实例组是整组共用材质/可见性 —— 先进来就摘出去 */
    const mesh = handle.group ? detach(built, op.id) : (handle.mesh as Mesh);
    if (!mesh) continue;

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
        if (changed) {
          mesh.material = next.length === 1 ? next[0]! : next;
          /* 材质可能否决投影（玻璃）。换掉之后要重记一次，并立刻把 castShadow 关掉；
             想重新打开的人调一次 setQuality（它会按 h3dCastShadow 全量重算）。 */
          const veto = next.some((m) => m.userData?.h3dNoShadow === true);
          mesh.userData.h3dMatNoShadow = veto;
          if (veto && mesh.castShadow) mesh.castShadow = false;
        }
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
