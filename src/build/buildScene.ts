/**
 * IR → three 场景。
 *
 * M1 版本：**不做合批**，一个物件一个 Mesh。先保证画面正确，
 * 合批单独做、并用"开/关合批两图应当一致"来验——否则画面不对时分不清是谁的问题。
 */
import {
  AmbientLight, Box3, BufferAttribute, Color, DirectionalLight, Group, HemisphereLight,
  InstancedBufferAttribute, InstancedMesh, Matrix3, Matrix4,
  Mesh, Object3D, PointLight, RectAreaLight, SpotLight, Vector3, BufferGeometry, type Material,
} from 'three';
import { DEFAULT_MATERIAL, type NormalizedIR, type Warning } from '../ir/normalize.js';
import type { LightType } from '../ir/types.js';
import { createMaterial } from '../materials/createMaterial.js';
import { createTexturePool, type TexturePool } from '../materials/texturePool.js';
import type { BakedSurface, BakeSpec } from '../materials/surface/bake.js';

/**
 * 一盏已建出来的灯。
 *
 * 运行时可改的只有数值（强度/颜色/位置/锥角…）；**类型与是否投影在 setScene 时定死**，
 * 因为 three 把灯的数量与类型编译进 shader 的 `NUM_*_LIGHTS`/`NUM_*_SHADOWS`，
 * 改它等于全场景重编译（200ms+，表现为"点一下开灯卡一下"）。
 * 想把灯关掉就写 `intensity: 0` —— 槽位还在，开回来只是改一个 uniform。
 */
export interface BuiltLight {
  /** `IR.lights.slots` 里的下标，`setLights` 用它寻址 */
  slot: number;
  type: LightType;
  /** 真正的 three 灯对象（sun 的 `target` 也在场景里，单独一个对象） */
  light: Object3D;
  /** 只有 sun 有：IR 声明的方位/仰角算出来的单位方向，改 `dir` 时在它附近重算 */
  dir: Vector3 | null;
  /** IR 声明的投影意愿；关灯时阴影会被冻结（不投影但也不花钱） */
  shadow: boolean;
}

export interface BuiltScene {
  root: Group;
  /** 主太阳：体积雾与光束要用它的方向与颜色。没有方向光时为 null */
  sun: { dir: Vector3; color: Color; intensity: number } | null;
  /**
   * 灯槽表：下标与 `IR.lights.slots` 一一对齐，空槽是 `null`。
   *
   * `setLights` 靠它寻址 —— 不用"场景里第几盏灯"那种位置寻址，那会在
   * three 自己插进来的 target 对象上错位。类型与投影意愿也记在这里（不可改，见 lights.ts）。
   */
  lights: (BuiltLight | null)[];
  /** 阴影拟合中心：太阳的位置 = 它 + 方向 × 60，`setLights({shadowFocus})` 改的就是它 */
  shadowFocus: Vector3;
  /**
   * `setLights` 动过灯（位置/朝向/强度）后置位，由 HomeRenderer 消费一次并触发阴影重画。
   * 不在这里直接摸 renderer：build 层不持有渲染器，也不需要知道有没有 shadow pass。
   */
  shadowDirty: boolean;
  /**
   * 独立 Mesh 的物件：id → Mesh。
   *
   * **只含没进实例组的物件** —— 进了组的那件不是独立 Mesh，写它的 matrix 没有意义。
   * 新代码请用 `items`（两条路径都能处理），`objects` 留着给"就是想要那个 Mesh"的场合。
   */
  objects: Map<string, Mesh>;
  /** 全部物件：id → { 所在 Mesh / 实例下标 }。实例下标 -1 = 独立 Mesh */
  items: Map<string, ItemHandle>;
  /** 实例组（只含 ≥2 件的组） */
  groups: InstancedGroup[];
  /**
   * 可变的场景计数器。patch 拆组会改变 mesh / 实例数，必须让 `counts` 跟着变
   * —— 否则 `stats` 会一直报"拆组前的数"，那是最容易骗到调用者的谎报。
   */
  counters: { meshes: number; instances: number };
  /**
   * 按物件自己的槽位描述符新建一套**独占**材质（拆组 / 独立化用）。
   *
   * 为什么不能沿用组里那个材质：组内材质是共享的，写它的 uniform 会污染同组其他件。
   * 如果这一件在快路组里，颜色/粗糙度/金属度来自 attribute，这里把它们取回来烤进材质
   * —— 摘出来之后的样子必须和摘之前一模一样。新材质登记在 patchMats 里，随场景释放。
   */
  makePrivateMaterials(id: string): Material[] | null;
  /** 每个资产的单位/轴向修正，setTransforms 要把 item.matrix × fix 写回 mesh */
  fixes: Map<string, Matrix4>;
  /** patch 用：每个物件的 uvMeters（换材质时要按同样的物理尺度铺） */
  uvByItem: Map<string, [number, number]>;
  /** patch 用：这个物件的内建材质要不要走米制盒式投影（见 IRAsset.uv） */
  uvBoxByItem: Map<string, boolean>;
  /** patch 建出来的材质：按 (物件#槽位#描述符) 缓存，dispose 时统一释放 */
  patchMats: Map<string, Material>;
  /**
   * 基底烘焙器（调用者给的那一个，原样带出来）。
   *
   * **patch 换材质必须用它**：烘焙是"把内核离屏渲成贴图 + mipmap/aniso"，
   * 不传它建出来的是解析式材质 —— 颜色/粗糙度回到逐像素 hash、法线没有 mipmap，
   * 木纹在掠射角立刻长回锯齿。这块地板只要换过一次材质就再也回不到烘焙路径，
   * 看起来像"烘焙只对初始那一份材质生效"。
   */
  bake?: (spec: BakeSpec) => BakedSurface;
  /** 贴图池：patch 换材质时也要按同一套 repeat / 所有权解析贴图 */
  textures: TexturePool;
  /** 当前材质总数（含 patch 新建的） */
  materialCount(): number;
  dispose(): void;
  counts: {
    /** 物件数（IR 里真正建出来的） */
    items: number;
    /** 场景里的 Mesh / InstancedMesh 对象数（= draw call 的容器数） */
    meshes: number;
    /** 进了实例组的物件数 */
    instances: number;
    groups: number;
    materials: number; lights: number; triangles: number; textures: number;
  };
}

export interface ItemHandle {
  /** 独立 Mesh，或它所在的那个 InstancedMesh（看 `group` 判断） */
  mesh: Mesh | InstancedMesh;
  /** 在实例组里的下标；-1 表示它就是独立 Mesh */
  instance: number;
  group: InstancedGroup | null;
  /** 共享的源几何（拆组时用它，别用组里那份带实例属性的包装几何） */
  geometry: BufferGeometry;
  /** 每个槽的 IR 材质 id（拆组/独立化时按它重建材质） */
  matIds: (string | null)[];
  uvMeters: [number, number];
  /** 内建材质走米制盒式投影（`uv1`），不碰资产自己的 uv */
  uvBox: boolean;
  /** 材质是不是这一件独占的（拆过组、或 setOverrides 独立化过） */
  privateMats: boolean;
}

export interface InstancedGroup {
  key: string;
  mesh: InstancedMesh;
  /** 实例下标 → 物件 id（换位置后要跟着改） */
  owners: string[];
  /**
   * 哪些维度由逐实例属性给（材质里那几项已中性化）。
   * `false` 的维度数值烤在材质里，改它必须拆组 —— 只看一个 `fast` 布尔会出错：
   * 基底材料的粗糙度是基底算出来的（`h3dRough` 直接替换 `roughnessFactor`），
   * 材质上的 roughly 根本不参与，再乘一次就会把墙变薄雾。
   */
  fast: { color: boolean; roughness: boolean; metalness: boolean };
}

export interface TransformPatch {
  id: string;
  /** IR 坐标（米 / Y-up）下的物件矩阵，列主序。库内部会再乘资产的 fix */
  matrix: ArrayLike<number>;
}

const DEG = Math.PI / 180;
const WHITE = new Color(1, 1, 1);

/**
 * 给实例组用的几何：**共享** position / normal / uv / index，只额外挂一个逐实例的 `aSurf`。
 *
 * 为什么不在源几何上直接加 attribute：一份几何会被多个组（甚至普通 Mesh）共用，
 * 挂上去就互相串了。也不能 `clone()` —— 那会把顶点数组整份复制一遍（高模上就是几十兆）。
 * 这里只新建壳对象，属性对象是同一份引用，GPU 上仍然只有一份 buffer。
 */
function groupGeometry(src: BufferGeometry, capacity: number): BufferGeometry {
  const g = new BufferGeometry();
  for (const [name, attr] of Object.entries(src.attributes)) {
    if (attr) g.setAttribute(name, attr);
  }
  if (src.index) g.setIndex(src.index);
  for (const gr of src.groups) g.addGroup(gr.start, gr.count, gr.materialIndex);
  const surf = new Float32Array(capacity * 3).fill(1);
  g.setAttribute('aSurf', new InstancedBufferAttribute(surf, 3));
  return g;
}

/**
 * 米制盒式投影：按顶点法线挑主轴，拿另外两个轴的位置当 uv。
 *
 * 为什么需要它：GLB 的 uv 是美术的摊平图（atlas 岛、任意尺度、任意朝向），
 * 拿它给内建材质铺木纹/板缝没有意义 —— 同一块"1.6×0.4m 橡木"在柜门上和在茶几上
 * 会变成两种大小。按**位置**投影出来的 uv 单位就是米（已经过资产的单位/轴向修正），
 * 于是"一块料多大"只由材质决定，与资产怎么展 UV 无关。
 *
 * 结果是写进 `uv1`（第二套 UV），不是覆盖 `uv` —— 资产自己的 uv 还要给文件贴图用。
 */
function boxUvProjection(geo: BufferGeometry, fix: Matrix4): BufferAttribute {
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  const n = pos.count;
  const out = new Float32Array(n * 2);
  const p = new Vector3();
  const nv = new Vector3();
  const nm = new Matrix3().getNormalMatrix(fix);
  for (let i = 0; i < n; i++) {
    p.fromBufferAttribute(pos, i).applyMatrix4(fix);
    /* 没有法线的几何（点云/脏数据）按"朝上"处理，至少能铺出一个面 */
    if (nor) nv.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize();
    else nv.set(0, 1, 0);
    const ax = Math.abs(nv.x), ay = Math.abs(nv.y), az = Math.abs(nv.z);
    let u: number;
    let v: number;
    if (ay >= ax && ay >= az) { u = p.x; v = p.z; }      // 朝上/下：地面
    else if (ax >= az) { u = p.z; v = p.y; }             // 朝 x：侧墙
    else { u = p.x; v = p.y; }                           // 朝 z：正/背墙
    out[i * 2] = u;
    out[i * 2 + 1] = v;
  }
  return new BufferAttribute(out, 2);
}

/** 方位角/仰角（度）→ 单位方向向量 */
export function directionFromAngles(azimuthDeg: number, elevationDeg: number): Vector3 {
  const az = azimuthDeg * DEG;
  const el = elevationDeg * DEG;
  return new Vector3(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    Math.cos(el) * Math.cos(az),
  ).normalize();
}

export function buildScene(
  ir: NormalizedIR,
  bake?: (spec: BakeSpec) => BakedSurface,
): BuiltScene {
  const root = new Group();
  root.name = 'home-renderer/scene';

  /**
   * 物件在世界里的高度（米）。`setRender({castShadowMinHeight})` 用它判断"这个摆件配不配投影"。
   * 几何 boundingBox 存在几何上（共享），乘上世界矩阵的 y 轴缩放即可。
   */
  const worldHeightOf = (geo: BufferGeometry, world: Matrix4): number => {
    if (!geo.boundingBox) geo.computeBoundingBox();
    const bb = geo.boundingBox;
    if (!bb || bb.isEmpty()) return 0;
    const sy = new Vector3().setFromMatrixColumn(world, 1).length();
    return (bb.max.y - bb.min.y) * sy;
  };

  /** UV 0~1 跨越多少米：优先用调用者声明的，缺省按包围盒最大的两个边推断 */
  const uvMetersOf = (asset: NonNullable<ReturnType<typeof ir.assets.get>>): [number, number] => {
    if (asset.uvMeters) return asset.uvMeters;
    const b = asset.bounds;
    const lo = b ? b[0] : [0, 0, 0];
    const hi = b ? b[1] : [1, 1, 1];
    const ext = [0, 1, 2].map(i => (hi[i] ?? 0) - (lo[i] ?? 0));
    const d = ext.sort((x, y) => y - x);
    return [Math.max(d[0] ?? 1, 1e-3), Math.max(d[1] ?? 1, 1e-3)];
  };

  /* ── 贴图 ─────────────────────────────────────────── */
  const textures = createTexturePool(ir.textures);

  /* ── 材质 ───────────────────────────────────────────
     两种变体，按"能不能逐实例给参数"区分：

     - `plain`：颜色/粗糙度/金属度都烤进材质（单体物件的路径，与没做实例化时一致）
     - `inst`：这三项中性化（白 / 1 / 1），真实值走 `instanceColor` 与 `aSurf` 属性，
       于是"同款不同色"的两件能进同一个实例组，拖颜色滑杆也只改自己那一行。

     中性化有前提：**这一件自己各个槽的颜色/粗糙度/金属度必须一致**（一个实例只有一个颜色），
     且不能是 `tint:'replace'`（那种材质的颜色就是覆盖语义，不能被中性化）。不满足就退回 `plain`，
     颜色进组键 —— 宁可多一个组，也不能让"2 号槽红、5 号槽灰"被渲染成一个色。 */
  const matCache = new Map<string, Material>();

  const descFor = (id: string | null) => (id ? ir.materials.get(id) : undefined) ?? DEFAULT_MATERIAL('__default');

  const needsUvOf = (desc: typeof ir.materials extends Map<string, infer M> ? M : never) =>
    desc.base !== 'generic' || desc.surface !== null || desc.pattern !== null
    || [desc.map, desc.normal?.map, desc.orm?.map, desc.ao?.map]
      .some((tid) => !!tid && !!ir.textures.get(tid)?.size);

  type FastDims = { color: boolean; roughness: boolean; metalness: boolean };

  const materialVariant = (
    id: string | null, uv: [number, number], inst: boolean, fast?: FastDims, box = false,
  ): Material => {
    const desc = descFor(id);
    const scale = needsUvOf(desc) ? `|${uv[0].toFixed(3)}x${uv[1].toFixed(3)}` : '';
    /* 变体要进键：同一个描述符在"单体 / 实例未中性化 / 各维中性化组合"下是不同的材质。
       box 也要进键：同一个描述符挂在"资产 UV"和"盒式投影"两件上，采样坐标不一样。 */
    const mode = fast ? `i${fast.color ? 'c' : ''}${fast.roughness ? 'r' : ''}${fast.metalness ? 'm' : ''}:` : '';
    const key = `${mode}${id ?? '__default'}${scale}${box ? '|box' : ''}`;
    const hit = matCache.get(key);
    if (hit) return hit;
    const src = fast
      ? {
          ...desc,
          color: fast.color ? '#ffffff' : desc.color,
          roughness: fast.roughness ? 1 : desc.roughness,
          metalness: fast.metalness ? 1 : desc.metalness,
        }
      : desc;
    const mat = createMaterial(src, uv, textures, inst, bake, box);
    mat.userData.h3dFast = fast ?? null;
    matCache.set(key, mat);
    return mat;
  };

  /* ── 物件 ───────────────────────────────────────────
     先分组、后建对象：几何 + 整套槽位材质 + 阴影标志都相同的物件合进一个
     InstancedMesh，draw call 从 N 降到 1（多槽几何是"每组 1 次"，不是每物件一次）。
     只有 1 件的组仍然用普通 Mesh。 */
  const tmp = new Matrix4();
  const fix = new Matrix4();
  const objects = new Map<string, Mesh>();
  const items = new Map<string, ItemHandle>();
  const groups: InstancedGroup[] = [];
  const fixes = new Map<string, Matrix4>();
  const uvByItem = new Map<string, [number, number]>();
  const uvBoxByItem = new Map<string, boolean>();
  const patchMats = new Map<string, Material>();
  const stat = { meshes: 0, objectCount: 0, instances: 0, triangles: 0 };

  interface Prep {
    id: string;
    item: typeof ir.items[number];
    geometry: BufferGeometry;
    matIds: (string | null)[];
    uvMeters: [number, number];
    uvBox: boolean;
    world: Matrix4;
    /** 每个维度单独判断能不能走逐实例属性 */
    fast: { color: boolean; roughness: boolean; metalness: boolean };
    /** 有程序化基底 / 拼缝 / 细节的材质，"粗糙度"由基底算，材质上的值不参与 */
    hasBase: boolean;
    color: Color;
    roughness: number;
    metalness: number;
  }

  const prepared: Prep[] = [];
  for (const item of ir.items) {
    const asset = ir.assets.get(item.asset);
    if (!asset) continue;

    const slots = Math.max(1, asset.slots);
    const uvMeters = uvMetersOf(asset);
    const matIds: (string | null)[] = [];
    let sameColor = true;
    let sameRough = true;
    let sameMetal = true;
    let noReplace = true;
    let hasBase = false;
    let color: Color | null = null;
    let roughness = 0;
    let metalness = 0;

    for (let s = 0; s < slots; s++) {
      const id = item.materials[s] ?? null;
      matIds.push(id);
      const d = descFor(id);
      if (d.tint === 'replace') noReplace = false;
      if (d.base !== 'generic' || d.surface !== null || d.pattern !== null) hasBase = true;
      const c = new Color(d.color);
      if (!color) { color = c; roughness = d.roughness; metalness = d.metalness; }
      else {
        if (c.getHex() !== color.getHex()) sameColor = false;
        if (d.roughness !== roughness) sameRough = false;
        if (d.metalness !== metalness) sameMetal = false;
      }
    }
    const fast = {
      /* tint:'replace' 的颜色就是覆盖语义，中性化会把"刷成纯白"变成"刷成白加原色" */
      color: sameColor && noReplace,
      /* 基底自己写 roughnessFactor，材质上那个数被丢掉 —— 这一维不能中性化 */
      roughness: sameRough && !hasBase,
      metalness: sameMetal,
    };

    fix.fromArray(asset.fix as number[]);
    fixes.set(item.id, fix.clone());
    tmp.fromArray(item.matrix).multiply(fix);
    uvByItem.set(item.id, uvMeters);
    uvBoxByItem.set(item.id, asset.uvBox);
    /* 盒式投影按资产算一次（几何是共享的）：写进 uv1，资产自己的 uv 原样留给文件贴图 */
    if (asset.uvBox && !asset.geometry.getAttribute('uv1')) {
      asset.geometry.setAttribute('uv1', boxUvProjection(asset.geometry, fix));
    }
    stat.objectCount++;
    stat.triangles += asset.triangles;

    prepared.push({
      id: item.id,
      item,
      geometry: asset.geometry,
      matIds,
      uvMeters,
      uvBox: asset.uvBox,
      world: tmp.clone(),
      fast,
      hasBase,
      color: color ?? new Color('#cccccc'),
      roughness,
      metalness,
    });
  }

  /** 组键：几何 + 每个槽的材质 + （不能走属性的维度就写死数值）+ 阴影标志 */
  interface Bucket {
    key: string;
    geometry: BufferGeometry;
    matIds: (string | null)[];
    uvMeters: [number, number];
    uvBox: boolean;
    fast: { color: boolean; roughness: boolean; metalness: boolean };
    entries: { id: string; world: Matrix4; color: Color; rough: number; metal: number }[];
  }
  const buckets = new Map<string, Bucket>();

  for (const p of prepared) {
    /* 玻璃也不进组：它是 transparent，必须按距离远→近单独排序；
       而实例组只能整组一次画，组内排不了。 */
    const shareable = p.item.visible && !p.matIds.some((id) => {
      const d = descFor(id);
      return d.alpha === 'blend' || d.base === 'glass';
    });
    if (shareable) {
      /* 不能走属性的维度，数值写进键里 —— 否则"同款不同粗糙度"的两件会被并进一组 */
      const dim = (id: string | null, on: boolean, pick: (d: ReturnType<typeof descFor>) => string) =>
        (on ? '*' : pick(descFor(id)));
      const slotKey = p.matIds.map((id) => [
        id ?? '_',
        dim(id, p.fast.color, (d) => String(d.color)),
        dim(id, p.fast.roughness, (d) => String(d.roughness)),
        dim(id, p.fast.metalness, (d) => String(d.metalness)),
      ].join('@')).join(',');
      const mode = `${p.fast.color ? 'c' : '-'}${p.fast.roughness ? 'r' : '-'}${p.fast.metalness ? 'm' : '-'}`;
      const key = `${mode}|${p.item.asset}|${slotKey}|${p.item.castShadow ? 1 : 0}${p.item.receiveShadow ? 1 : 0}`;
      let b = buckets.get(key);
      if (!b) {
        b = {
          key, geometry: p.geometry, matIds: p.matIds, uvMeters: p.uvMeters, uvBox: p.uvBox,
          fast: p.fast, entries: [],
        };
        buckets.set(key, b);
      }
      b.entries.push({ id: p.id, world: p.world, color: p.color, rough: p.roughness, metal: p.metalness });
      continue;
    }
    /* 不可见或半透明的：单独成 Mesh，行为与"没做实例化"时完全一致 */
    singleMesh(p);
  }

  function singleMesh(p: Prep): Mesh {
    const mats = p.matIds.map((id) => materialVariant(id, p.uvMeters, false, undefined, p.uvBox));
    const mesh = new Mesh(p.geometry, mats.length === 1 ? mats[0]! : mats);
    mesh.name = p.id;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(p.world);
    mesh.matrixWorldNeedsUpdate = true;
    mesh.visible = p.item.visible;
    /* 三件事要分开记，否则互相覆盖：
       - h3dCastShadow：IR 的意愿（item.castShadow），setRender 换档时按它恢复；
       - h3dMatNoShadow：材质的否决（玻璃）—— 薄玻璃投影会在地板上压出一块实心黑影；
       - castShadow：两者相与的最终结果。 */
    const vetoShadow = mats.some((mm) => mm.userData?.h3dNoShadow === true);
    mesh.castShadow = p.item.castShadow && !vetoShadow;
    mesh.receiveShadow = p.item.receiveShadow;
    mesh.userData.dynamic = p.item.dynamic;
    mesh.userData.h3dCastShadow = p.item.castShadow;
    mesh.userData.h3dMatNoShadow = vetoShadow;
    mesh.userData.h3dHeight = worldHeightOf(p.geometry, p.world);
    root.add(mesh);
    objects.set(p.id, mesh);
    items.set(p.id, {
      mesh,
      instance: -1,
      group: null,
      geometry: p.geometry,
      matIds: p.matIds.slice(),
      uvMeters: p.uvMeters,
      uvBox: p.uvBox,
      privateMats: false,
    });
    stat.meshes++;
    return mesh;
  }

  for (const b of buckets.values()) {
    if (b.entries.length === 1) {
      /* 凑不齐 2 件的组：还是普通 Mesh，别为省 0 个 draw call 加一层间接 */
      singleMesh(prepared.find((x) => x.id === b.entries[0]!.id)!);
      continue;
    }

    const fast = b.fast;
    const mats = b.matIds.map((id) => materialVariant(id, b.uvMeters, true, fast, b.uvBox));
    const geometry = groupGeometry(b.geometry, b.entries.length);
    const inst = new InstancedMesh(geometry, mats.length === 1 ? mats[0]! : mats, b.entries.length);
    inst.name = `h3d-inst:${b.entries.length}`;
    inst.matrixAutoUpdate = false;
    const p0 = prepared.find((x) => x.id === b.entries[0]!.id)!;
    inst.castShadow = p0.item.castShadow;
    inst.receiveShadow = p0.item.receiveShadow;
    inst.userData.dynamic = p0.item.dynamic;
    inst.userData.h3dFast = fast;
    /* 整组共用一次 depth pass，所以按"组里最高的那件"判断，宁可多投也不漏 */
    inst.userData.h3dCastShadow = p0.item.castShadow;
    inst.userData.h3dHeight = Math.max(
      ...b.entries.map((e) => worldHeightOf(b.geometry, e.world)),
    );

    const surf = geometry.getAttribute('aSurf') as InstancedBufferAttribute;
    const owners: string[] = [];
    const group: InstancedGroup = { key: b.key, mesh: inst, owners, fast };
    b.entries.forEach((e, i) => {
      inst.setMatrixAt(i, e.world);
      /* 哪一维中性化了才写哪一维；没中性化的维度写"单位值"，让材质里的数值照常生效 */
      inst.setColorAt(i, fast.color ? e.color : WHITE);
      surf.setXYZ(i, fast.roughness ? e.rough : 1, fast.metalness ? e.metal : 1, 1);
      owners.push(e.id);
      items.set(e.id, {
        mesh: inst,
        instance: i,
        group,
        geometry: b.geometry,
        matIds: b.matIds.slice(),
        uvMeters: b.uvMeters,
        uvBox: b.uvBox,
        privateMats: false,
      });
    });
    inst.count = b.entries.length;
    inst.instanceMatrix.needsUpdate = true;
    inst.instanceColor!.needsUpdate = true;
    surf.needsUpdate = true;
    /* 实例的包围盒不跟着 setTransforms 自动更新；关掉视锥剔除，别让它"整组消失"。
       阴影相机贴合要用 boundingBox，这里先算一遍。 */
    inst.frustumCulled = false;
    inst.computeBoundingBox();
    inst.computeBoundingSphere();

    root.add(inst);
    groups.push(group);
    stat.meshes++;
    stat.instances += b.entries.length;
  }


  /* ── 灯 ───────────────────────────────────────────── */
  const lights = new Group();
  lights.name = 'home-renderer/lights';
  let sunInfo: BuiltScene['sun'] = null;
  const shadowFocus = new Vector3(...(ir.lights.shadowFocus ?? [0, 1, 0]));
  const lightSlots: (BuiltLight | null)[] = ir.lights.slots.map(() => null);
  /** 关着的灯：阴影贴图冻结（不投影、也不每帧花钱）；开灯时再解冻 */
  const freezeIfOff = (light: object, intensity: number): void => {
    const sh = (light as { shadow?: { autoUpdate: boolean; needsUpdate: boolean } }).shadow;
    if (!sh) return;
    if (intensity > 0) return;
    sh.autoUpdate = false;
    sh.needsUpdate = false;
  };

  for (let i = 0; i < ir.lights.slots.length; i++) {
    const slot = ir.lights.slots[i];
    if (!slot) continue;
    switch (slot.type) {
      case 'sun': {
        const dir = directionFromAngles(slot.dir?.[0] ?? 0, slot.dir?.[1] ?? 45);
        const light = new DirectionalLight(new Color(slot.color), slot.intensity);
        light.position.copy(shadowFocus).addScaledVector(dir, 60);
        light.target.position.copy(shadowFocus);
        light.castShadow = slot.shadow;
        /* 记下"IR 想让它投影"和它自己的基准尺寸：setRender 只在两者之间做限制，
           不回写 IR。基准尺寸不同是有意的 —— 聚光照亮范围小，1024 够用。 */
        light.userData.h3dShadowWanted = slot.shadow;
        light.userData.h3dShadowSize = 2048;
        light.shadow.mapSize.set(2048, 2048);
        light.shadow.bias = -0.0004;
        light.shadow.normalBias = 0.03;
        freezeIfOff(light, slot.intensity);
        lights.add(light, light.target);
        lightSlots[i] = { slot: i, type: 'sun', light, dir: dir.clone(), shadow: slot.shadow };
        sunInfo = { dir: dir.clone(), color: new Color(slot.color), intensity: slot.intensity };
        break;
      }
      case 'spot': {
        const pos = new Vector3(...(slot.pos ?? [0, 2, 0]));
        const tgt = new Vector3(...(slot.target ?? [pos.x, 0, pos.z]));
        const light = new SpotLight(
          new Color(slot.color), slot.intensity, slot.distance, slot.angle, slot.penumbra, slot.decay,
        );
        light.position.copy(pos);
        light.target.position.copy(tgt);
        light.castShadow = slot.shadow;
        light.userData.h3dShadowWanted = slot.shadow;
        light.userData.h3dShadowSize = 1024;
        light.shadow.mapSize.set(1024, 1024);
        light.shadow.bias = -0.0012;
        light.shadow.normalBias = 0.02;
        freezeIfOff(light, slot.intensity);
        lights.add(light, light.target);
        lightSlots[i] = { slot: i, type: 'spot', light, dir: null, shadow: slot.shadow };
        break;
      }
      case 'point': {
        const light = new PointLight(
          new Color(slot.color), slot.intensity, slot.distance, slot.decay,
        );
        light.position.set(...(slot.pos ?? [0, 2, 0]));
        lights.add(light);
        lightSlots[i] = { slot: i, type: 'point', light, dir: null, shadow: false };
        break;
      }
      case 'hemi': {
        const light = new HemisphereLight(new Color(slot.skyColor), new Color(slot.groundColor), slot.intensity);
        lights.add(light);
        lightSlots[i] = { slot: i, type: 'hemi', light, dir: null, shadow: false };
        break;
      }
      case 'area': {
        /* 区域光要 LTC 查找表：表由 HomeRenderer 在 setScene 里 init（一次，全局静态数据），
           灯本身在这里建，setLights 才能按槽位寻址到它。 */
        const light = new RectAreaLight(new Color(slot.color), slot.intensity, ...(slot.size ?? [1, 1]));
        if (slot.matrix) {
          const m = new Matrix4().fromArray(slot.matrix);
          light.position.setFromMatrixPosition(m);
          light.quaternion.setFromRotationMatrix(m);
        }
        lights.add(light);
        lightSlots[i] = { slot: i, type: 'area', light, dir: null, shadow: false };
        break;
      }
    }
  }
  root.add(lights);

  return {
    root,
    sun: sunInfo,
    lights: lightSlots,
    shadowFocus,
    shadowDirty: false,
    objects,
    fixes,
    uvByItem,
    uvBoxByItem,
    items,
    groups,
    counters: stat,
    makePrivateMaterials(id: string) {
      const handle = items.get(id);
      if (!handle) return null;
      const inst = handle.group ? (handle.mesh as InstancedMesh) : null;
      const over: { color?: string; roughness?: number; metalness?: number } = {};
      if (inst && handle.group) {
        const f = handle.group.fast;
        /* 只把"确实由属性给"的维度取回来；其余维度的数值本来就在材质里，取回来反而会丢 */
        if (f.color) {
          const c = new Color();
          inst.getColorAt(handle.instance, c);
          over.color = `#${c.getHexString()}`;
        }
        if (f.roughness || f.metalness) {
          const surf = inst.geometry.getAttribute('aSurf') as InstancedBufferAttribute;
          if (f.roughness) over.roughness = surf.getX(handle.instance);
          if (f.metalness) over.metalness = surf.getY(handle.instance);
        }
      }
      return handle.matIds.map((mid, i) => {
        const desc = descFor(mid);
        const src = Object.keys(over).length ? { ...desc, ...over } : desc;
        const mat = createMaterial(src, handle.uvMeters, textures, false, bake, handle.uvBox);
        patchMats.set(`priv:${id}:${i}:${patchMats.size}`, mat);
        return mat;
      });
    },
    patchMats,
    textures,
    bake,
    materialCount: () => matCache.size + patchMats.size,
    counts: {
      get items() { return stat.objectCount; },
      get meshes() { return stat.meshes; },
      get instances() { return stat.instances; },
      get groups() { return groups.length; },
      get materials() { return matCache.size + patchMats.size; },
      get lights() { return lights.children.length; },
      get triangles() { return stat.triangles; },
      get textures() { return textures.count(); },
    },
    dispose() {
      for (const m of matCache.values()) m.dispose();
      matCache.clear();
      for (const m of patchMats.values()) m.dispose();
      patchMats.clear();
      /* 贴图所有权随 setScene 移交，场景换掉就释放（含 KTX2 的 image.close） */
      textures.dispose();
      for (const g of groups) g.mesh.dispose();
      groups.length = 0;
      items.clear();
      objects.clear();
      fixes.clear();
      uvByItem.clear();
      uvBoxByItem.clear();
      root.clear();
    },
  };
}

/**
 * 高频变换通道：只改已有 Mesh 的矩阵，不建/删对象，也不重编译材质。
 *
 * 坏 id / 坏矩阵只记 warning，绝不抛异常——拖动过程中调用者可能拿到过期 id。
 */
export function applyTransforms(built: BuiltScene | null, patches: readonly TransformPatch[]): Warning[] {
  const warnings: Warning[] = [];
  if (!patches?.length) return warnings;
  const tmp = new Matrix4();
  for (const p of patches) {
    if (!p || typeof p.id !== 'string') {
      warnings.push({ code: 'TRANSFORM_BAD_ID', path: 'setTransforms', message: '变换项缺 id' });
      continue;
    }
    const handle = built?.items.get(p.id);
    const fix = built?.fixes.get(p.id);
    if (!handle || !fix) {
      warnings.push({ code: 'TRANSFORM_UNKNOWN_ID', path: `setTransforms.${p.id}`, message: `未知物件 ${p.id}` });
      continue;
    }
    const m = p.matrix;
    if (!m || m.length !== 16 || !Array.from(m).every(Number.isFinite)) {
      warnings.push({ code: 'TRANSFORM_BAD_MATRIX', path: `setTransforms.${p.id}`, message: '矩阵必须是 16 个有限数字' });
      continue;
    }
    tmp.fromArray(m as number[]).multiply(fix);
    if (!handle.group) {
      const mesh = handle.mesh as Mesh;
      mesh.matrix.copy(tmp);
      mesh.matrixWorldNeedsUpdate = true;
    } else {
      /* 实例化：只写这一行 instanceMatrix，整组共用一次上传；不碰场景拓扑 */
      const inst = handle.mesh as InstancedMesh;
      inst.setMatrixAt(handle.instance, tmp);
      inst.instanceMatrix.needsUpdate = true;
    }
  }
  return warnings;
}

/** 阴影相机贴合：把方向光/聚光灯的投影范围收到场景包围盒，避免分辨率浪费与裁切 */
export function fitShadowToScene(root: Object3D, pad = 0.6): void {
  root.updateMatrixWorld(true);
  const box = new Box3().setFromObject(root);
  if (box.isEmpty()) return;
  const center = box.getCenter(new Vector3());
  const size = box.getSize(new Vector3());
  const radius = Math.max(size.x, size.y, size.z) * 0.75 + pad;

  root.traverse(o => {
    const light = o as DirectionalLight;
    if (!light.isDirectionalLight || !light.castShadow) return;
    const cam = light.shadow.camera;
    cam.left = -radius;
    cam.right = radius;
    cam.top = radius;
    cam.bottom = -radius;
    cam.near = 0.5;
    cam.far = radius * 4;
    cam.updateProjectionMatrix();
    // 方向必须在改 target 之前取出来：先 copy(center) 再减 target 会得到零向量，
    // 灯会停在场景中心、退化成一个"原地坏掉"的方向光（表现为全黑）
    const dir = light.position.clone().sub(light.target.position).normalize();
    light.target.position.copy(center);
    light.position.copy(center).addScaledVector(dir, radius * 2);
    light.shadow.needsUpdate = true;
  });
}
