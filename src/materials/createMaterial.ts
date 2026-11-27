/**
 * 材质描述符 → three 材质。
 *
 * 基底是 `generic` 时就是一条平色 PBR，不注入任何 shader（零成本）。
 * 有基底时把程序化表面注入进去：颜色乘在 diffuse 上（调用者的 tint 仍然生效），
 * 粗糙度与法线由基底给。
 *
 * 贴图通道（M2-4）与程序化基底是**叠加**关系，不是二选一：
 *   · `map` 乘在 `color` 上 → `baseColorFactor × 贴图`，也就是 glTF 的 tint 语义；
 *   · `orm` 一张图喂三个槽（R=AO / G=粗糙 / B=金属），`roughness`/`metalness` 退化成乘数；
 *   · 基底图案仍然叠进 diffuse —— 给"贴图 + 程序化微结构"留了路，也能只用其中一层。
 */
import { Color, DoubleSide, FrontSide, MeshStandardMaterial, Vector2, type Material } from 'three';
import type { NormalizedMaterial } from '../ir/normalize.js';
import { applyExtensions, applyInstanceParams } from './surface/inject.js';
import type { TexturePool } from './texturePool.js';

export function createMaterial(
  m: NormalizedMaterial,
  uvMeters: [number, number],
  textures: TexturePool,
  /** 会挂在 InstancedMesh 上：注入 `aSurf`，让粗糙度/金属度能逐实例给 */
  instanced = false,
): Material {
  const mat = new MeshStandardMaterial({
    color: new Color(m.color),
    roughness: m.roughness,
    metalness: m.metalness,
    side: m.doubleSided ? DoubleSide : FrontSide,
    transparent: m.alpha === 'blend',
    alphaTest: m.alpha === 'mask' ? m.alphaCutoff : 0,
    name: m.id,
    // 画面走 composer：材质输出线性，色调映射交给末尾的 OutputPass，
    // 否则会映射两次（实测整体亮度 +13%）
    toneMapped: false,
  });

  /* ── 贴图 ───────────────────────────────────────────────
     所有权已随 setScene 移交，这里只赋值，不 dispose、不改调用者的原对象。 */
  const resolve = (id: string | null | undefined) => textures.resolve(id, uvMeters);

  /* tint:'replace' = 纯色压平：连贴图一起丢掉，只剩 baseColorFactor。
     注意 orm / normal 不受影响 —— "刷成纯色"不该把表面的凹凸也刷没。 */
  if (m.tint !== 'replace') {
    const map = resolve(m.map);
    if (map) mat.map = map;
  }

  const orm = resolve(m.orm?.map);
  if (orm) {
    /* glTF 的 ORM 打包：three 正好按 R/G/B 分别读 ao/roughness/metalness 三槽 */
    mat.aoMap = orm;
    mat.roughnessMap = orm;
    mat.metalnessMap = orm;
    mat.aoMapIntensity = m.orm?.aoStrength ?? 1;
  }
  const ao = resolve(m.ao?.map);
  if (ao) {
    mat.aoMap = ao;
    mat.aoMapIntensity = m.ao?.strength ?? 1;
  }

  const normal = resolve(m.normal?.map);
  if (normal) {
    mat.normalMap = normal;
    const s = m.normal?.scale ?? 1;
    /* three 没有"贴图级 flipY"开关：DirectX 朝下的法线图要翻绿通道，
       等价于 normalScale.y 取负（glTF 是 OpenGL 朝上，默认不翻） */
    mat.normalScale = new Vector2(s, m.normal?.flipY ? -s : s);
  }

  if (m.emissive.intensity > 0) {
    mat.emissive = new Color(m.emissive.color);
    mat.emissiveIntensity = m.emissive.intensity;
    const em = resolve(m.emissive.map);
    if (em) mat.emissiveMap = em;
  }

  /* 逐实例参数的开关：走自己的 define，别用 three 的 USE_INSTANCING
     （那个只在顶点着色器前缀里定义，片元里拿不到） */
  if (instanced) mat.defines = { ...(mat.defines ?? {}), H3D_INSTANCED: '' };

  /* 三层注入：
     - surface：UV 空间图案（只有声明了基底才有）
     - pattern：米制拼缝（板条 / 方砖），叠在基底上面
     - detail：世界空间微起伏（bump.amount > 0 就有，纯色材质也吃得到） */
  const sf = m.surface;
  const wantsSurface = m.base !== 'generic' || sf !== null;
  const injected = applyExtensions(mat, {
    instanced,
    uvMeters,
    surface: wantsSurface
      ? {
          base: m.base,
          size: sf?.size ?? [1, 1],
          colors: sf?.colors?.length ? sf.colors : [],
          params: sf?.params?.length ? sf.params : [],
          seed: sf?.seed ?? 0,
          bump: m.bump.amount,
          uvMeters,
        }
      : null,
    pattern: m.pattern,
    detail: m.bump.amount > 0
      ? { scale: m.bump.scale, amount: m.bump.amount, aspect: m.bump.aspect }
      : null,
  });
  /* 没有任何程序化层、但要在实例组里用的材质（例如 GLB 原材质）：
     用轻量注入补上 aSurf。两条路径互斥，不会出现两个 onBeforeCompile 互相覆盖。 */
  if (!injected && instanced) applyInstanceParams(mat);
  return mat;
}
