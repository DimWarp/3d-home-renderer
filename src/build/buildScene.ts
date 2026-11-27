/**
 * IR → three 场景。
 *
 * M1 版本：**不做合批**，一个物件一个 Mesh。先保证画面正确，
 * 合批单独做、并用"开/关合批两图应当一致"来验——否则画面不对时分不清是谁的问题。
 */
import {
  AmbientLight, Box3, Color, DirectionalLight, Group, HemisphereLight, InstancedMesh, Matrix4,
  Mesh, Object3D, PointLight, SpotLight, Vector3, type BufferGeometry, type Material,
} from 'three';
import type { NormalizedIR, Warning } from '../ir/normalize.js';
import { createMaterial } from '../materials/createMaterial.js';
import { createTexturePool, type TexturePool } from '../materials/texturePool.js';

export interface BuiltScene {
  root: Group;
  /** 主太阳：体积雾与光束要用它的方向与颜色。没有方向光时为 null */
  sun: { dir: Vector3; color: Color; intensity: number } | null;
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
  /** 每个资产的单位/轴向修正，setTransforms 要把 item.matrix × fix 写回 mesh */
  fixes: Map<string, Matrix4>;
  /** patch 用：每个物件的 uvMeters（换材质时要按同样的物理尺度铺） */
  uvByItem: Map<string, [number, number]>;
  /** patch 建出来的材质：按 (物件#槽位#描述符) 缓存，dispose 时统一释放 */
  patchMats: Map<string, Material>;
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
}

export interface InstancedGroup {
  key: string;
  mesh: InstancedMesh;
  /** 实例下标 → 物件 id（换位置后要跟着改） */
  owners: string[];
}

export interface TransformPatch {
  id: string;
  /** IR 坐标（米 / Y-up）下的物件矩阵，列主序。库内部会再乘资产的 fix */
  matrix: ArrayLike<number>;
}

const DEG = Math.PI / 180;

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

export function buildScene(ir: NormalizedIR): BuiltScene {
  const root = new Group();
  root.name = 'home-renderer/scene';

  /* ── 贴图 ─────────────────────────────────────────── */
  const textures = createTexturePool(ir.textures);

  /* ── 材质 ─────────────────────────────────────────── */
  const matCache = new Map<string, Material>();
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

  /* ── 物件 ───────────────────────────────────────────
     先分组、后建对象：几何 + 整套槽位材质 + 阴影标志都相同的物件合进一个
     InstancedMesh，draw call 从 N 降到 1（多槽几何是"每组 1 次"，不是每物件一次）。

     只有 1 件的组仍然用普通 Mesh：包一层 InstancedMesh 只多一次矩阵间接，
     却要给 patch / setTransforms 多铺一条分支，还可能把"单件"的语义搅乱。 */
  const tmp = new Matrix4();
  const fix = new Matrix4();
  const objects = new Map<string, Mesh>();
  const items = new Map<string, ItemHandle>();
  const groups: InstancedGroup[] = [];
  const fixes = new Map<string, Matrix4>();
  const uvByItem = new Map<string, [number, number]>();
  const patchMats = new Map<string, Material>();
  /* 用可变计数器 + getter 暴露：patch 拆组会改变 mesh / 实例数，counts 不能是快照 */
  const stat = { meshes: 0, objectCount: 0, instances: 0, triangles: 0 };

  /** 组键：几何 + 每个槽的材质（含 uvMeters 派生）+ 阴影标志 */
  interface Bucket {
    key: string;
    geometry: BufferGeometry;
    material: Material | Material[];
    entries: { id: string; world: Matrix4 }[];
  }
  const buckets = new Map<string, Bucket>();

  const materialFor = (id: string | null, uvMeters: [number, number]): { mat: Material; key: string } => {
    const desc = id ? ir.materials.get(id) : undefined;
    const physicalMap = !!desc && [desc.map, desc.normal?.map, desc.orm?.map, desc.ao?.map]
      .some((tid) => !!tid && !!ir.textures.get(tid)?.size);
    const needsUv = !!desc
      && (desc.base !== 'generic' || desc.surface !== null || desc.pattern !== null || physicalMap);
    const key = needsUv
      ? `${id}|${uvMeters[0].toFixed(3)}x${uvMeters[1].toFixed(3)}`
      : (id ?? '__default');
    const hit = matCache.get(key);
    if (hit) return { mat: hit, key };
    const mat = createMaterial(
      desc ?? {
        id: '__default', base: 'generic', bump: { scale: 22, amount: 0, aspect: [1, 1, 1] }, surface: null,
        pattern: null, map: null, color: '#cccccc', tint: 'multiply', roughness: 1, metalness: 0,
        normal: null, orm: null, ao: null, emissive: { color: '#000', map: null, intensity: 0 },
        alpha: 'opaque', alphaCutoff: 0.5, doubleSided: false, defaultOverlay: null,
      },
      uvMeters,
      textures,
    );
    matCache.set(key, mat);
    return { mat, key };
  };

  /* 先把材质预备好（分组要看材质身份），再决定谁进组、谁单独成 Mesh */
  const prepared: {
    id: string;
    item: typeof ir.items[number];
    geometry: BufferGeometry;
    material: Material | Material[];
    matKeys: string[];
    transparent: boolean;
    world: Matrix4;
    uvMeters: [number, number];
    triangles: number;
  }[] = [];

  for (const item of ir.items) {
    const asset = ir.assets.get(item.asset);
    if (!asset) continue;

    const slots = Math.max(1, asset.slots);
    const uvMeters = uvMetersOf(asset);
    const mats: Material[] = [];
    const matKeys: string[] = [];
    for (let s = 0; s < slots; s++) {
      const r = materialFor(item.materials[s] ?? null, uvMeters);
      mats.push(r.mat);
      matKeys.push(r.key);
    }

    // 世界矩阵 = item.matrix × 单位/轴向修正
    fix.fromArray(asset.fix as number[]);
    fixes.set(item.id, fix.clone());
    tmp.fromArray(item.matrix).multiply(fix);
    uvByItem.set(item.id, uvMeters);
    stat.objectCount++;
    stat.triangles += asset.triangles;

    prepared.push({
      id: item.id,
      item,
      geometry: asset.geometry,
      material: mats.length === 1 ? mats[0]! : mats,
      matKeys,
      /* 透明件不进实例组：必须按距离远→近排序，组内没法单独排（架构 §7.3） */
      transparent: mats.some((m) => m.transparent),
      world: tmp.clone(),
      uvMeters,
      triangles: asset.triangles,
    });
  }

  for (const p of prepared) {
    const shareable = p.item.visible && !p.transparent;
    if (shareable) {
      const key = `${p.id && ''}${p.item.asset}|${p.matKeys.join(',')}|${
        p.item.castShadow ? 1 : 0}${p.item.receiveShadow ? 1 : 0}`;
      let b = buckets.get(key);
      if (!b) {
        b = { key, geometry: p.geometry, material: p.material, entries: [] };
        buckets.set(key, b);
      }
      b.entries.push({ id: p.id, world: p.world });
      continue;
    }
    /* 不可见或半透明的：单独成 Mesh，行为与"没做实例化"时完全一致 */
    const mesh = new Mesh(p.geometry, p.material);
    mesh.name = p.id;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(p.world);
    mesh.matrixWorldNeedsUpdate = true;
    mesh.visible = p.item.visible;
    mesh.castShadow = p.item.castShadow;
    mesh.receiveShadow = p.item.receiveShadow;
    mesh.userData.dynamic = p.item.dynamic;
    root.add(mesh);
    objects.set(p.id, mesh);
    items.set(p.id, { mesh, instance: -1, group: null });
    stat.meshes++;
  }

  for (const b of buckets.values()) {
    if (b.entries.length === 1) {
      /* 凑不齐 2 件的组：还是普通 Mesh，别为省 0 个 draw call 加一层间接 */
      const e = b.entries[0]!;
      const p = prepared.find((x) => x.id === e.id)!;
      const mesh = new Mesh(b.geometry, b.material);
      mesh.name = e.id;
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(e.world);
      mesh.matrixWorldNeedsUpdate = true;
      mesh.visible = p.item.visible;
      mesh.castShadow = p.item.castShadow;
      mesh.receiveShadow = p.item.receiveShadow;
      mesh.userData.dynamic = p.item.dynamic;
      root.add(mesh);
      objects.set(e.id, mesh);
      items.set(e.id, { mesh, instance: -1, group: null });
      stat.meshes++;
      continue;
    }

    const inst = new InstancedMesh(b.geometry, b.material, b.entries.length);
    inst.name = `h3d-inst:${b.entries.length}`;
    inst.matrixAutoUpdate = false;
    const p0 = prepared.find((x) => x.id === b.entries[0]!.id)!;
    inst.castShadow = p0.item.castShadow;
    inst.receiveShadow = p0.item.receiveShadow;
    inst.userData.dynamic = p0.item.dynamic;

    /* 组对象必须整组共用同一个引用：patch 拆组时要靠 indexOf 找到它 */
    const owners: string[] = [];
    const group: InstancedGroup = { key: b.key, mesh: inst, owners };
    b.entries.forEach((e, i) => {
      inst.setMatrixAt(i, e.world);
      owners.push(e.id);
      items.set(e.id, { mesh: inst, instance: i, group });
    });
    inst.count = b.entries.length;
    inst.instanceMatrix.needsUpdate = true;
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
  for (const slot of ir.lights.slots) {
    if (!slot) continue;
    switch (slot.type) {
      case 'sun': {
        const dir = directionFromAngles(slot.dir?.[0] ?? 0, slot.dir?.[1] ?? 45);
        const target = new Vector3(...(ir.lights.shadowFocus ?? [0, 1, 0]));
        const light = new DirectionalLight(new Color(slot.color), slot.intensity);
        light.position.copy(target).addScaledVector(dir, 60);
        light.target.position.copy(target);
        light.castShadow = slot.shadow;
        light.shadow.mapSize.set(2048, 2048);
        light.shadow.bias = -0.0004;
        light.shadow.normalBias = 0.03;
        lights.add(light, light.target);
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
        light.shadow.mapSize.set(1024, 1024);
        light.shadow.bias = -0.0012;
        light.shadow.normalBias = 0.02;
        lights.add(light, light.target);
        break;
      }
      case 'point': {
        const light = new PointLight(
          new Color(slot.color), slot.intensity, slot.distance, slot.decay,
        );
        light.position.set(...(slot.pos ?? [0, 2, 0]));
        lights.add(light);
        break;
      }
      case 'hemi': {
        const light = new HemisphereLight(new Color(slot.skyColor), new Color(slot.groundColor), slot.intensity);
        lights.add(light);
        break;
      }
      case 'area': {
        // 区域光需要 LTC 查找表，在 HomeRenderer 里统一初始化后延迟挂载
        const placeholder = new Object3D();
        placeholder.name = 'pending-area-light';
        placeholder.userData.area = {
          color: slot.color, intensity: slot.intensity,
          matrix: slot.matrix, size: slot.size,
        };
        lights.add(placeholder);
        break;
      }
    }
  }
  root.add(lights);

  return {
    root,
    sun: sunInfo,
    objects,
    fixes,
    uvByItem,
    items,
    groups,
    counters: stat,
    patchMats,
    textures,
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
