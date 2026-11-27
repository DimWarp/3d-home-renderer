/**
 * IR → three 场景。
 *
 * M1 版本：**不做合批**，一个物件一个 Mesh。先保证画面正确，
 * 合批单独做、并用"开/关合批两图应当一致"来验——否则画面不对时分不清是谁的问题。
 */
import {
  AmbientLight, Box3, Color, DirectionalLight, Group, HemisphereLight, Matrix4,
  Mesh, Object3D, PointLight, SpotLight, Vector3, type Material,
} from 'three';
import type { NormalizedIR, Warning } from '../ir/normalize.js';
import { createMaterial } from '../materials/createMaterial.js';
import { createTexturePool, type TexturePool } from '../materials/texturePool.js';

export interface BuiltScene {
  root: Group;
  /** 主太阳：体积雾与光束要用它的方向与颜色。没有方向光时为 null */
  sun: { dir: Vector3; color: Color; intensity: number } | null;
  /** 高频通道用：id → Mesh。只写 matrix，不碰场景拓扑 */
  objects: Map<string, Mesh>;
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
  counts: { meshes: number; materials: number; lights: number; triangles: number; textures: number };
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
  /* 材质缓存键必须带 uvMeters：程序化基底按"一块料多少米"铺，
     同一个材质铺在地板和茶几上是不同的平铺次数 */
  const materialFor = (id: string | null, uvMeters: [number, number]): Material => {
    const desc = id ? ir.materials.get(id) : undefined;
    /* 带程序化基底或拼缝层的材质才按 uvMeters 拆：平色材质与尺度无关，拆了只会白涨材质数。
       拼缝层也吃 uvMeters（缝宽按米算），所以它同样要拆。 */
    /* 声明了 `texture.size` 的贴图也按米平铺，同样要按 uvMeters 拆材质 */
    const physicalMap = !!desc && [desc.map, desc.normal?.map, desc.orm?.map, desc.ao?.map]
      .some((tid) => !!tid && !!ir.textures.get(tid)?.size);
    const needsUv = !!desc
      && (desc.base !== 'generic' || desc.surface !== null || desc.pattern !== null || physicalMap);
    const key = needsUv
      ? `${id}|${uvMeters[0].toFixed(3)}x${uvMeters[1].toFixed(3)}`
      : (id ?? '__default');
    const hit = matCache.get(key);
    if (hit) return hit;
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
    return mat;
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

  /* ── 物件 ─────────────────────────────────────────── */
  const tmp = new Matrix4();
  const fix = new Matrix4();
  const objects = new Map<string, Mesh>();
  const fixes = new Map<string, Matrix4>();
  const uvByItem = new Map<string, [number, number]>();
  const patchMats = new Map<string, Material>();
  let meshes = 0;
  let triangles = 0;

  for (const item of ir.items) {
    const asset = ir.assets.get(item.asset);
    if (!asset) continue;

    const slots = Math.max(1, asset.slots);
    const uvMeters = uvMetersOf(asset);
    const mats: Material[] = [];
    for (let s = 0; s < slots; s++) mats.push(materialFor(item.materials[s] ?? null, uvMeters));

    const mesh = new Mesh(asset.geometry, mats.length === 1 ? mats[0]! : mats);
    mesh.name = item.id;
    objects.set(item.id, mesh);
    uvByItem.set(item.id, uvMeters);

    // 世界矩阵 = item.matrix × 单位/轴向修正
    fix.fromArray(asset.fix as number[]);
    fixes.set(item.id, fix.clone());
    tmp.fromArray(item.matrix);
    tmp.multiply(fix);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(tmp);
    mesh.matrixWorldNeedsUpdate = true;

    mesh.visible = item.visible;
    mesh.castShadow = item.castShadow;
    mesh.receiveShadow = item.receiveShadow;
    mesh.userData.dynamic = item.dynamic;

    root.add(mesh);
    meshes++;
    triangles += asset.triangles;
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
    patchMats,
    textures,
    materialCount: () => matCache.size + patchMats.size,
    counts: {
      meshes, materials: matCache.size, lights: lights.children.length, triangles,
      textures: textures.count(),
    },
    dispose() {
      for (const m of matCache.values()) m.dispose();
      matCache.clear();
      for (const m of patchMats.values()) m.dispose();
      patchMats.clear();
      /* 贴图所有权随 setScene 移交，场景换掉就释放（含 KTX2 的 image.close） */
      textures.dispose();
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
    const mesh = built?.objects.get(p.id);
    const fix = built?.fixes.get(p.id);
    if (!mesh || !fix) {
      warnings.push({ code: 'TRANSFORM_UNKNOWN_ID', path: `setTransforms.${p.id}`, message: `未知物件 ${p.id}` });
      continue;
    }
    const m = p.matrix;
    if (!m || m.length !== 16 || !Array.from(m).every(Number.isFinite)) {
      warnings.push({ code: 'TRANSFORM_BAD_MATRIX', path: `setTransforms.${p.id}`, message: '矩阵必须是 16 个有限数字' });
      continue;
    }
    tmp.fromArray(m as number[]).multiply(fix);
    mesh.matrix.copy(tmp);
    mesh.matrixWorldNeedsUpdate = true;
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
