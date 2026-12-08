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
  type InstancedMesh, type Material, type MeshPhysicalMaterial, type MeshStandardMaterial,
  type Texture,
} from 'three';
import { normalizeMaterial, DEFAULT_MATERIAL, type Warning } from '../ir/normalize.js';
import type { IRMaterial } from '../ir/types.js';
import { createMaterial } from '../materials/createMaterial.js';
import {
  isOverlayKind, overlayPattern, writePatternUniforms,
  type OverlayTuning, type PatternUniforms,
  isOverlayPose,
} from '../materials/pattern.js';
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

  /* ── §8.8 参数面（只写属性 / uniform，除标注 recompile 的跨 0 情形） ── */
  /** 贴图层倍率 / 旋转（度） */
  textureScale?: number;
  textureRotation?: number;
  /** 法线贴图强度（乘在已挂的 normalScale 上） */
  normalScale?: number;
  /** 整体凹凸：倍率 / 转 90° / 强度倍率 */
  unevennessScale?: number;
  unevennessRotate90?: boolean;
  unevennessAmount?: number;
  /** 纹样层：'none' | 'stripe' | 'checker' | 'plank' | 'tile' / 强度 0~100 */
  overlayTexture?: 'none' | 'stripe' | 'checker' | 'plank' | 'tile' | 'herringbone';
  overlayStrength?: number;
  /**
   * 整层转 90°（只转纹样，不转基底）。原来的 `overlayScale` 已删除：
   * 格子现在由 `overlayLength/Width/Band` 按米直接给，不再有整体倍率。
   */
  overlayRotate?: boolean;
  /**
   * 每格姿态 —— **三选一，互斥**（缺省 'none'）。可选值随纹样种类不同：
   * 板条只有 'mirror'，方砖有 'mirror' / 'rotate4' / 'tileRotate'。
   * `describe().overlayParams[kind]` 给出当前种类可用的那一组。
   */
  overlayPose?: 'none' | 'mirror' | 'rotate4' | 'tileRotate';
  /* 纹样层的逐项工艺量（legacy 面板里"纹 · xx"那一组）。每一种纹样只认其中一部分，
     不适用的项会被忽略（例如板条的错缝参数对方砖没有意义）。 */
  /** 缝宽（米） */
  overlaySeam?: number;
  /** 缝深 0~1（缝色混多深 + 缝隙多深） */
  overlayDepth?: number;
  /** 每块色差 0~1 */
  overlayTint?: number;
  /** 缝色 */
  overlayColor?: string | number;
  /** 板长 / 砖边 / 方格边长（米） */
  overlayLength?: number;
  /** 板宽（米） */
  overlayWidth?: number;
  /** 条纹条带宽（米） */
  overlayBand?: number;
  /** 错缝规则：'random' 每行独立 / 'rows' 每 rows 行循环错开 dist */
  overlayStagger?: 'random' | 'rows';
  /** 规则错缝的周期行数 */
  overlayRows?: number;
  /** 规则错缝一个周期累计错开几个板长 */
  overlayDist?: number;
  /** 物理属性；跨 0（或 specular ≠ 缺省）会重编译 three 的宏 */
  clearcoat?: number;
  clearcoatRoughness?: number;
  sheen?: number;
  sheenColor?: string | number;
  sheenRoughness?: number;
  anisotropy?: number;
  anisotropyRotation?: number;
  specularIntensity?: number;
  specularColor?: string | number;
  transmission?: number;
  thickness?: number;
  attenuationColor?: string | number;
  ior?: number;
  /** 玻璃专用：true = 挡光（不再否决投影）。见 IRMaterial.blockLight */
  blockLight?: boolean;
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
  /**
   * 换槽位材质。数组下标对应材质槽；`null` = 库的默认中性材质。
   *
   * `fresh: true` 跳过「(物件, 槽位, 描述符)」缓存，强制新建一份材质。
   * 用于"描述符没变、但后台的烘焙输入变了"的场合（例如木材形状常量）；
   * 正常换材质不要用它，否则来回切换会一直新建实例。
   */
  | { op: 'materials'; id: string; slots: readonly (IRMaterial | null | undefined)[]; fresh?: boolean }
  | { op: 'materialParams'; id: string; slot: number; params: MaterialParamsPatch };

type WarnFn = (w: Warning) => void;

const push = (warn: WarnFn, code: string, path: string, message: string) =>
  warn({ code, path, message });

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/* 纹样层所有可 patch 的项。用一张表而不是逐条 ||，新增一项时不会漏掉触发条件 */
const OVERLAY_KEYS = [
  'overlayTexture', 'overlayStrength',
  'overlayRotate', 'overlayPose',
  'overlaySeam', 'overlayDepth', 'overlayTint', 'overlayColor',
  'overlayLength', 'overlayWidth', 'overlayBand',
  'overlayStagger', 'overlayRows', 'overlayDist',
] as const;

/** 一个材质槽对应的材质句柄（只有注入过扩展的材质才有） */
interface Handle {
  uniforms: Record<string, { value: unknown }>;
  base: string | null;
  baseBump: number;
  /** 基底的出厂粗糙度（§8.8 的粗糙度是绝对值，落库时除以它） */
  baseRough?: number;
  /** 纹样层的状态快照：kind/强度 + 手调过的逐项工艺量（patch 每次整套重算） */
  overlay?: {
    kind: string; strength: number; tuning: OverlayTuning;
  } | null;
  /** 整体凹凸：当前值 + 基准（base 是**未乘** unevenness 倍率的出厂量，倍率乘它） */
  detail?: {
    scale: number; amount: number;
    base?: { scale: number; amount: number };
  } | null;
}

/**
 * 贴图层变换（§8.8 textureScale/Rotation）：一个材质槽只养**一对**克隆，
 * 拖滑杆时反复改 repeat/rotation（都是 uniform），不再克隆。
 * ponytail: 这对克隆不进 texturePool，随材质一起留在场景里直到换场景；
 * 每个槽最多一张，实际开销封顶在"材质槽数"。
 */
function applyTextureTransform(mat: Material, key: string, scale: number, rotation: number): void {
  const ud = (mat.userData ??= {}) as { h3dTx?: Record<string, { src: Texture; tex: Texture | null }> };
  const store = (ud.h3dTx ??= {});
  const slot = store[key];
  const current = (mat as unknown as Record<string, Texture | null>)[key];
  if (!current) return;
  const src = slot?.src ?? current;
  if (!slot) store[key] = { src, tex: null };
  if (scale === 1 && rotation === 0) {
    (mat as unknown as Record<string, Texture | null>)[key] = src;
    return;
  }
  let tex = store[key]!.tex;
  if (!tex) {
    tex = src.clone();
    tex.needsUpdate = true;
    store[key]!.tex = tex;
  }
  tex.repeat.set(src.repeat.x * scale, src.repeat.y * scale);
  tex.center.set(0.5, 0.5);
  tex.rotation = rotation;
  (mat as unknown as Record<string, Texture | null>)[key] = tex;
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
    /* 没注入扩展 = 纯 PBR 材质（GLB 原材质那种）：没有程序化图案，
       但**贴图是有的** —— 贴图缩放/旋转/法线强度仍然要生效。 */
    if (patchIn.roughness !== undefined && std.roughness !== undefined) {
      std.roughness = clamp01(patchIn.roughness);
    }
    if (patchIn.textureScale !== undefined || patchIn.textureRotation !== undefined) {
      const state = ((mat.userData ??= {}) as { h3dTxState?: { scale?: number; rotation?: number } }).h3dTxState ?? {};
      const scale = patchIn.textureScale ?? state.scale ?? 1;
      const rotation = ((patchIn.textureRotation ?? ((state.rotation ?? 0) * 180) / Math.PI) * Math.PI) / 180;
      state.scale = scale;
      state.rotation = rotation;
      ((mat.userData ??= {}) as { h3dTxState?: unknown }).h3dTxState = state;
      for (const key of ['map', 'normalMap', 'aoMap', 'roughnessMap', 'metalnessMap', 'emissiveMap']) {
        applyTextureTransform(mat, key, scale, rotation);
      }
    }
    if (patchIn.normalScale !== undefined) {
      const st = (mat as unknown as { normalScale?: { x: number; y: number } }).normalScale;
      if (st) {
        const sign = st.y < 0 ? -1 : 1;
        st.x = Math.max(0, patchIn.normalScale);
        st.y = Math.max(0, patchIn.normalScale) * sign;
      }
    }
    /* 名单必须覆盖**所有**走程序化层的项：以前漏了纹样/整体凹凸/物理属性，
       调用者在"没有基底的材质"上选纹样会**静默无效**（没有 warning、没有画面变化），
       面板看起来坏了，其实是这一层根本不存在。 */
    const ignored = [
      'colors', 'size', 'params', 'seed', 'bump', 'detailScale', 'detailAmount',
      'seam', 'seamDepth', 'seamTint', 'seamAmount',
      'overlayTexture', 'overlayStrength',
      'overlayRotate', 'overlayPose',
      'overlaySeam', 'overlayDepth', 'overlayTint', 'overlayColor',
      'overlayLength', 'overlayWidth', 'overlayBand',
      'overlayStagger', 'overlayRows', 'overlayDist',
      'unevennessScale', 'unevennessRotate90', 'unevennessAmount',
      'clearcoat', 'clearcoatRoughness', 'sheen', 'sheenColor', 'sheenRoughness',
      'anisotropy', 'anisotropyRotation',
      'specularIntensity', 'specularColor',
      'transmission', 'thickness', 'attenuationColor', 'ior',
    ].filter((k) => (patchIn as Record<string, unknown>)[k] !== undefined);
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
    /* 有基底时粗糙度是一条曲线（导管孔、皮革裂纹都会扰动它），所以这里写的是
       **偏移量**：§8.8 的绝对值 − 基底出厂值。基平面的起伏保留，整体挪到目标值。
       平色材质没有曲线，直接写材质自己的 roughness（见上面的无 handle 分支）。 */
    const add = need('uRoughAdd');
    if (add) add.value = clamp01(patchIn.roughness) - (handle.baseRough ?? 1);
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

  /* ── §8.8 的其余项 ─────────────────────────────────────────── */

  /* 整体凹凸：倍率乘在基底的基准频率/强度上；旋转是 90° 勾选（0 或 π/2）。
     这一层不是所有内建材质都有（织物/透明没有，见 bases.ts 的 detailPreset）：
     三档要一起判断，别报三条一样的 warning。 */
  const unevenKeys: [string, unknown][] = [
    ['unevennessScale', patchIn.unevennessScale],
    ['unevennessRotate90', patchIn.unevennessRotate90],
    ['unevennessAmount', patchIn.unevennessAmount],
  ];
  const unevenAsked = unevenKeys.some(([, v]) => v !== undefined);
  /* 判据用句柄上的 detail 而不是 uniform：`uDetScale` 一直在（值 0），
     有没有这一层只看注入时建没建（织物 / 透明没有）。 */
  const detScale = u.uDetScale as { value: number } | undefined;
  if (unevenAsked && !handle.detail) {
    push(warn, 'PATCH_PARAM_UNSUPPORTED', path,
      '这个材质没有整体凹凸层（织物 / 透明没有这一层），忽略 '
      + unevenKeys.filter(([, v]) => v !== undefined).map(([k]) => k).join('/'));
  } else {
    /* 倍率乘**基准**（base），不是乘当前值：场景里存过 unevenness=2 时，
       当前值已经含 2×，再按当前值乘就是 4×（面板上却写着 2×）。 */
    const baseScale = handle.detail?.base?.scale ?? handle.detail?.scale;
    const baseAmount = handle.detail?.base?.amount ?? handle.detail?.amount;
    if (patchIn.unevennessScale !== undefined && detScale) {
      detScale.value = Math.max(0, (baseScale ?? detScale.value) * Math.max(0, patchIn.unevennessScale));
    }
    if (patchIn.unevennessRotate90 !== undefined && u.uDetRot) {
      u.uDetRot.value = patchIn.unevennessRotate90 ? Math.PI / 2 : 0;
    }
    if (patchIn.unevennessAmount !== undefined && u.uDetAmount) {
      u.uDetAmount.value = Math.max(0, (baseAmount ?? u.uDetAmount.value) * Math.max(0, patchIn.unevennessAmount));
    }
  }

  /* 纹样层：整层常驻（`uPatAmt=0` 不生效），所以"从无到有"只是把参数写上去。
     **必须写全套**：缝宽 / 缝深 / 每块色差 / 缝色分别在 `uPatP`/`uPatTint`/`uPatColor` 里，
     只改 kind 和 cell 的话，原本没有纹样的料会沿用"空纹样"的 1mm 缝 + 缝深 0 ——
     画面上就是"选了纹样却什么都没发生"（原本只有地板（自带 pattern）看起来是好的）。
     厂值从 `materials/pattern.ts` 的 `OVERLAY_DEFAULT` 取，与 normalize 同一张表，
     所以"面板换一次纹样"和"存盘再读"得到的是同一条缝。 */
  const overlayKind = patchIn.overlayTexture;
  const touchOverlay = OVERLAY_KEYS.some((k) => (patchIn as Record<string, unknown>)[k] !== undefined);
  if (touchOverlay) {
    /* 六个 uniform 是一组：有基底的内建材质全都注入了，只注入了 detail 的没有 */
    const pat = (u.uPatCell && u.uPatP && u.uPatTint && u.uPatColor && u.uPatAmt && u.uPatKind)
      ? (u as unknown as PatternUniforms)
      : null;
    if (!pat) {
      push(warn, 'PATCH_PARAM_UNSUPPORTED', path,
        '这个材质没有纹样层（没有程序化基底），先把槽位换成内建材质再叠纹样');
    } else {
      const prev = handle.overlay;
      const kind = overlayKind === undefined ? prev?.kind : overlayKind;
      const strength = patchIn.overlayStrength === undefined
        ? (prev?.strength ?? 1)
        : Math.min(100, Math.max(0, patchIn.overlayStrength)) / 100;
      if (kind === 'none' || kind === undefined) {
        /* 关掉：只归零强度，整套参数留着 —— 再选一个 kind 时不必反推厂值 */
        pat.uPatAmt.value = 0;
        handle.overlay = null;
      } else if (isOverlayKind(kind)) {
        /* **换种类 = 换了一套参数**（legacy 也是这个语义：换纹理回到该纹理的默认值），
           所以 kind 变了就把逐项值丢掉、只继承强度；否则从板条换到方砖会带着
           板长 1.9m 去铺砖，缝宽也会跟着错。姿态开关同理：板条的镜像不该带到方砖。 */
        const keep = overlayKind === undefined || overlayKind === prev?.kind;
        const t: OverlayTuning = keep ? { ...(prev?.tuning ?? {}) } : {};
        const put = <K extends keyof OverlayTuning>(key: K, v: OverlayTuning[K] | undefined): void => {
          if (v !== undefined) t[key] = v;
        };
        put('seam', patchIn.overlaySeam);
        put('depth', patchIn.overlayDepth);
        put('tint', patchIn.overlayTint);
        put('color', patchIn.overlayColor);
        put('length', patchIn.overlayLength);
        put('width', patchIn.overlayWidth);
        put('band', patchIn.overlayBand);
        put('stagger', patchIn.overlayStagger);
        put('rows', patchIn.overlayRows === undefined ? undefined : Math.max(1, Math.round(patchIn.overlayRows)));
        put('dist', patchIn.overlayDist);
        put('rotate', patchIn.overlayRotate);
        /* 姿态三选一：一个字段覆盖三个旧开关，选"无"就是 pose:'none' */
        if (patchIn.overlayPose !== undefined) {
          t.pose = isOverlayPose(patchIn.overlayPose) ? patchIn.overlayPose : 'none';
        }
        /* 方砖/方格是正方形：给了"砖边/边长"就两个轴一起走，
           没给 width 时 overlayPattern 自己会把两边对齐。 */
        if (kind === 'tile' || kind === 'checker' || kind === 'stripe') delete t.width;
        writePatternUniforms(pat, overlayPattern(kind, t), strength);
        handle.overlay = { kind, strength, tuning: t };
      }
    }
  }

  /* 贴图层缩放 / 旋转：对已挂的 map / normal / orm(两槽) / ao / emissive 一起作用 */
  if (patchIn.textureScale !== undefined || patchIn.textureRotation !== undefined) {
    const ud = (mat.userData ?? {}) as { h3dTxState?: { scale?: number; rotation?: number } };
    ud.h3dTxState = ud.h3dTxState ?? {};
    const scale = patchIn.textureScale ?? ud.h3dTxState.scale ?? 1;
    const rotation = ((patchIn.textureRotation ?? ((ud.h3dTxState.rotation ?? 0) * 180) / Math.PI) * Math.PI) / 180;
    ud.h3dTxState.scale = scale;
    ud.h3dTxState.rotation = rotation;
    for (const key of ['map', 'normalMap', 'aoMap', 'roughnessMap', 'metalnessMap', 'emissiveMap']) {
      applyTextureTransform(mat, key, scale, rotation);
    }
    /* 程序化基底没有贴图，但"第一层"是它的图案 —— 缩放/旋转移进 UV，
       两者用同一组参数（§8.8 的贴图层本来就包含"调用者自带的图"和"内置图案"）。 */
    const texScale = u.uTexScale as { value: number } | undefined;
    const texRot = u.uTexRot as { value: number } | undefined;
    if (texScale) texScale.value = Math.max(0, scale);
    if (texRot) texRot.value = rotation;
  }

  if (patchIn.normalScale !== undefined) {
    const st = (mat as unknown as { normalScale?: { x: number; y: number } }).normalScale;
    if (st) {
      const sign = st.y < 0 ? -1 : 1;
      st.x = Math.max(0, patchIn.normalScale);
      st.y = Math.max(0, patchIn.normalScale) * sign;
      mat.needsUpdate = true;
    }
  }

  /* 物理属性：直接写 three 的属性。跨 0 的项要 needsUpdate（宏变了） */
  const phys = mat as MeshPhysicalMaterial;
  if (patchIn.clearcoat !== undefined) {
    const v = clamp01(patchIn.clearcoat);
    if ((phys.clearcoat > 0) !== (v > 0)) mat.needsUpdate = true;
    phys.clearcoat = v;
  }
  if (patchIn.clearcoatRoughness !== undefined) phys.clearcoatRoughness = clamp01(patchIn.clearcoatRoughness);
  if (patchIn.sheen !== undefined) {
    const v = clamp01(patchIn.sheen);
    if ((phys.sheen > 0) !== (v > 0)) mat.needsUpdate = true;
    phys.sheen = v;
  }
  if (patchIn.sheenColor !== undefined) (phys.sheenColor as unknown as Color).set(patchIn.sheenColor);
  if (patchIn.sheenRoughness !== undefined) phys.sheenRoughness = clamp01(patchIn.sheenRoughness);
  if (patchIn.anisotropy !== undefined) {
    const v = clamp01(patchIn.anisotropy);
    if ((phys.anisotropy > 0) !== (v > 0)) mat.needsUpdate = true;
    phys.anisotropy = v;
  }
  if (patchIn.anisotropyRotation !== undefined) phys.anisotropyRotation = (patchIn.anisotropyRotation * Math.PI) / 180;
  if (patchIn.specularIntensity !== undefined) phys.specularIntensity = clamp01(patchIn.specularIntensity);
  if (patchIn.specularColor !== undefined) (phys.specularColor as unknown as Color).set(patchIn.specularColor);
  if (patchIn.transmission !== undefined) {
    const v = clamp01(patchIn.transmission);
    if ((phys.transmission > 0) !== (v > 0)) mat.needsUpdate = true;
    phys.transmission = v;
  }
  if (patchIn.thickness !== undefined) phys.thickness = Math.max(0, patchIn.thickness);
  if (patchIn.attenuationColor !== undefined) (phys.attenuationColor as unknown as Color).set(patchIn.attenuationColor);
  if (patchIn.ior !== undefined) phys.ior = Math.min(2.5, Math.max(1, patchIn.ior));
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
        const box = built.uvBoxByItem.get(op.id) ?? false;
        let changed = false;
        for (let i = 0; i < Math.min(op.slots.length, next.length); i++) {
          const raw = op.slots[i];
          if (raw === undefined) continue;          // undefined = 这个槽不动
          const desc = raw === null
            ? DEFAULT_MATERIAL('__default')
            : normalizeMaterial(raw, `${op.id}.slot${i}`, (code, p, message) => emit({ code, path: p, message }));
          if (raw != null && !desc) continue;      // 描述符坏了：保留原材质
          const key = `${op.id}#${i}#${JSON.stringify(desc)}`;
          let mat = op.fresh ? undefined : built.patchMats.get(key);
          if (!mat) {
            /* `built.bake` 必须一路传下去：漏了它，换一次材质就从"烘焙贴图"
               退回解析式 shader —— 木纹的锯齿/摩尔纹当场回来，而且切回原来的
               基底也救不回（换回走的是新描述符 → 新材质 → 还是解析式）。 */
            mat = createMaterial(desc!, uv as [number, number], built.textures, false, built.bake, box);
            /* fresh 的新材质不进缓存：它是"这次新烤的一张图"，不是描述符的规范产物 */
            if (!op.fresh) built.patchMats.set(key, mat);
          }
          if (next[i] !== mat) {
            next[i] = mat;
            changed = true;
          }
        }
        if (changed) {
          mesh.material = next.length === 1 ? next[0]! : next;
          /* 材质可能否决投影（玻璃）。换掉之后要重记一次，并立刻把 castShadow 关掉；
             想重新打开的人调一次 setRender（它会按 h3dCastShadow 全量重算）。 */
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
        /* 「阻挡光源」不是 uniform，是材质上的否决标记 + mesh 的 castShadow：
           两侧都要跟着改，否则 setRender 换档时按旧标记又翻回去。 */
        const block = (op.params as MaterialParamsPatch | undefined)?.blockLight;
        if (block !== undefined) {
          if (mat.userData?.h3d?.base !== 'glass') {
            push(emit, 'PATCH_PARAM_UNSUPPORTED', `${path}.slot${slot}`,
              '只有玻璃材质有「阻挡光源」，忽略');
          } else {
            mat.userData.h3dNoShadow = !block;
            const veto = mats.some((m) => m.userData?.h3dNoShadow === true);
            mesh.userData.h3dMatNoShadow = veto;
            mesh.castShadow = mesh.userData.h3dCastShadow === true && !veto;
            if (built) built.shadowDirty = true;
          }
        }
        break;
      }

      default:
        push(emit, 'PATCH_BAD_OP', path, `不认识的 op：${(op as { op?: string }).op ?? '?'}`);
    }
  }
  return out;
}
