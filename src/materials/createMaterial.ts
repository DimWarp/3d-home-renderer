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
 *
 * 物理属性（§8.8）：只有调用者真的声明了 clearcoat / sheen / anisotropy /
 * specular / transmission 中的一项，才升级成 `MeshPhysicalMaterial`；
 * 否则仍是 `MeshStandardMaterial` —— physical 的每一条宏都是白付的 shader 变体。
 */
import {
  Color, DoubleSide, FrontSide, MeshPhysicalMaterial, MeshStandardMaterial, Vector2, type Material,
} from 'three';
import type { NormalizedMaterial } from '../ir/normalize.js';
import { applyExtensions, applyInstanceParams } from './surface/inject.js';
import { detailPreset, resolveBase } from './surface/bases.js';
import type { BakedSurface, BakeSpec } from './surface/bake.js';
import type { TexturePool } from './texturePool.js';

const WHITE = '#ffffff';

export function createMaterial(
  m: NormalizedMaterial,
  uvMeters: [number, number],
  textures: TexturePool,
  /** 会挂在 InstancedMesh 上：注入 `aSurf`，让粗糙度/金属度能逐实例给 */
  instanced = false,
  /**
   * 基底烘焙器。有它时内建基底的图案不再逐像素求值，而是采样烘焙贴图
   * （mipmap + 各向异性，远处不再有摩尔纹）。没有它（node 环境）退回解析式。
   */
  bake?: (spec: BakeSpec) => BakedSurface,
  /**
   * 内建材质走**米制盒式投影**（`IRAsset.uv:'box'`）：资产自己的 uv 是摊平图，
   * 只留给文件贴图；程序化基底按顶点位置投影出来的 `uv1` 采样。
   * 对 `base:'generic'`（文件材质本身）没有意义，那种材质不吃这套。
   */
  uvBox = false,
): Material {
  const base = resolveBase(m.base);
  const ph = m.physical;

  /* 基底目录里出厂就带的物理属性（legacy 的 sheen / cc），调用者没写才用 */
  const clearcoat = ph.clearcoat ?? base?.clearcoat ?? 0;
  const sheen = ph.sheen ?? base?.sheen ?? 0;
  const sheenColor = ph.sheenColor ?? base?.sheenColor ?? WHITE;
  const specularIntensity = ph.specularIntensity ?? 1;
  const specularColor = ph.specularColor ?? WHITE;
  const transmission = ph.transmission ?? 0;
  const anisotropy = ph.anisotropy ?? 0;

  const sf = m.surface;
  const wantsSurface = m.base !== 'generic' || sf !== null;

  /* 内建材质一律 MeshPhysicalMaterial：六类里每一类都至少有一项物理参数
     （木/织物的柔光、石/涂料的清漆与镜面、金属的各向异性、透明的透射），
     用 Standard 的话 `patch({op:'materialParams', params:{clearcoat}})` 会静默无效。
     只有"没有基底的纯数据材质"（GLB 原材质那种）才走 Standard —— 那种材质
     本来就没有这些滑杆。 */
  const isPhysical = wantsSurface
    || clearcoat > 0 || sheen > 0 || anisotropy > 0 || transmission > 0
    || specularIntensity !== 1 || specularColor !== WHITE;

  /* 玻璃是个例外：它**必须**是透明混合 + 双面 + 不写深度，否则就不是玻璃。
     这是"基底决定材质类"的唯一一处 —— 其余基底只在 shader 里做文章。
     （真折射 transmission 是另一条路，必须显式 opt-in，见 §8.8 的红线 1。） */
  const isGlass = m.base === 'glass';

  const common = {
    color: new Color(m.color),
    roughness: m.roughness,
    metalness: m.metalness,
    side: (isGlass || m.doubleSided ? DoubleSide : FrontSide) as typeof FrontSide,
    transparent: isGlass || m.alpha === 'blend',
    alphaTest: m.alpha === 'mask' ? m.alphaCutoff : 0,
    /* 不写深度：两块玻璃交叠时不该互相切掉对方的像素。
       深度**测试**照旧开着，所以不透明物体仍能正确挡住玻璃。 */
    depthWrite: !isGlass,
    name: m.id,
    // 画面走 composer：材质输出线性，色调映射交给末尾的 OutputPass，
    // 否则会映射两次（实测整体亮度 +13%）
    toneMapped: false,
  };

  const mat = isPhysical
    ? new MeshPhysicalMaterial(common)
    : new MeshStandardMaterial(common);

  if (mat instanceof MeshPhysicalMaterial) {
    /* §8.8 的直映射项。全部走 three 自己的属性，不另开 uniform 通道。 */
    mat.clearcoat = Math.min(1, Math.max(0, clearcoat));
    mat.clearcoatRoughness = Math.min(1, Math.max(0, ph.clearcoatRoughness ?? 0.3));
    mat.sheen = Math.min(1, Math.max(0, sheen));
    mat.sheenColor = new Color(sheenColor);
    mat.sheenRoughness = Math.min(1, Math.max(0, ph.sheenRoughness ?? 0.5));
    mat.specularIntensity = Math.min(1, Math.max(0, specularIntensity));
    mat.specularColor = new Color(specularColor);
    mat.anisotropy = Math.min(1, Math.max(0, anisotropy));
    mat.anisotropyRotation = ph.anisotropyRotation ?? 0;
    mat.transmission = Math.min(1, Math.max(0, transmission));
    if (mat.transmission > 0) {
      mat.thickness = Math.max(0, ph.thickness ?? 0);
      mat.attenuationColor = new Color(ph.attenuationColor ?? WHITE);
      mat.ior = Math.min(2.5, Math.max(1, ph.ior ?? 1.5));
    }
  }

  /* ── 贴图 ───────────────────────────────────────────────
     所有权已随 setScene 移交，这里只赋值，不 dispose、不改调用者的原对象。
     textureScale / textureRotation 的作用域是"这一件的所有贴图"（§8.8：贴图层）。 */
  const tx = m.texture;
  /* 换不换坐标系，是**逐材质**的判断，不是逐资产的：`asset.uv:'box'` 只说"标准 UV 怎么算"，
     至于这份材质用不用它，看它自己有没有吃 UV 的程序化层。
     文件材质（`base:'generic'` + GLB 原贴图）没有任何程序化层，必须继续用资产自己的 uv ——
     不然沙发的 atlas 贴图会被投影坐标采样，布料纹理当场散架。 */
  /* 口径与注入器一致：有程序化基底（或显式 surface）才吃 UV，纹样层也吃。
     `resolveBase('generic')` 是有的（一条平色内核），所以不能拿它当"内建材质"的判据 ——
     文件材质正是 `generic` + 无 surface，必须留在资产 uv 上。 */
  const uvBoxed = uvBox && (m.pattern !== null || (wantsSurface && resolveBase(m.base) !== null));
  /* 盒式投影下 `uv1` 就是米：贴图的米制 repeat 直接用 1/size，
     并且要挂到 channel 1（three 按 `texture.channel` 选 uv 属性）。 */
  const texUvMeters: [number, number] = uvBoxed ? [1, 1] : uvMeters;
  const resolve = (id: string | null | undefined) =>
    textures.resolve(id, texUvMeters, {
      scale: tx.scale, rotation: tx.rotation, channel: uvBoxed ? 1 : 0,
    });

  /* tint:'replace' = 纯色压平：连贴图一起丢掉，只剩 baseColorFactor。
     注意 orm / normal 不受影响 —— "刷成纯色"不该把表面的凹凸也刷没。 */
  if (m.tint !== 'replace') {
    const map = resolve(m.map);
    if (map) mat.map = map;
  }
  /* glTF baseColorFactor 的 alpha（磨砂灯罩 0.25 这类）。只有透明混合用得上：
     opaque 的 alpha 通道本来就不参与混合，写了也只是个没用的数。 */
  if (mat.transparent) mat.opacity = m.opacity;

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

  /* ── 基底烘焙 ──────────────────────────────────────────
     把"每像素跑几十次 hash"换成两次纹理采样（mipmap + 各向异性），
     远处的高频自动收敛，不再有摩尔纹/锯齿。通用材质没有图案，跳过。

     **玻璃不烘焙**：它的内核是常数（`col = uC0; rough = uP.y; h = 0`），烘焙没有
     任何性能收益，代价却有两个 —— ① 烘焙路径不注入 `SURFACE_HEADER`，而玻璃的
     菲涅耳段（`GLASS_FRAG_USE`）直接读 `uP` / `uC1`，两个 uniform 没人声明，
     片元着色器编译失败、整块材质不绘制（表现为"换成玻璃就看不见了"）；
     ② `uP.y`（磨砂）被焊进 aux 贴图，拖滑杆不重烤就无效。 */
  let baked: BakedSurface | null = null;
  if (bake && base && wantsSurface && m.base !== 'generic' && !isGlass) {
    baked = bake({
      def: base,
      colors: (sf?.colors?.length ? sf.colors : base.colors).map(String),
      params: sf?.params?.length ? sf.params : base.params,
      seed: sf?.seed ?? base.seed,
      bump: base.bump,
    });
    /* 颜色/粗糙度不挂 mat.map/roughnessMap：注入段用 `vUvM / uSize` 采样，
       和解析式那条路径**同一个坐标**（米制 UV ÷ 一块料多少米），
       也就不用为每件不同的 uvMeters 去 clone 贴图、改 repeat。
       three 的 sRGB 解码是按纹理格式走的，手采样照样生效。 */
    mat.roughness = 1;
    /* 法线必须走 three 的 normalMap 槽（切线空间变换、normalScale 都靠它），
       它的 UV 是 `uv × repeat`，所以要把"米制 ÷ 一块料"换算成 repeat。 */
    /* 和 applyExtensions 里 uSize 的口径一致：surface.size 没给/非法就退回基底出厂尺寸 */
    const sz: [number, number] = [
      sf?.size?.[0] && sf.size[0] > 1e-4 ? sf.size[0] : base.size[0],
      sf?.size?.[1] && sf.size[1] > 1e-4 ? sf.size[1] : base.size[1],
    ];
    const texScale = tx.scale || 1;
    const nm = baked.normalMap.clone();
    nm.repeat.set(
      Math.max(1e-4, (texUvMeters[0] / sz[0]) * texScale),
      Math.max(1e-4, (texUvMeters[1] / sz[1]) * texScale),
    );
    /* 法线也必须跟着换坐标系：颜色/粗糙度走 vUvM（盒式投影），法线却走资产 uv 的话，
       木纹和它的凹凸会各铺各的（看着像"浮雕没对齐花纹"）。 */
    if (uvBoxed) nm.channel = 1;
    nm.needsUpdate = true;
    mat.normalMap = nm;
    const ns = baked.normalScale * (m.normal?.scale ?? 1);
    mat.normalScale.set(ns, ns);
  }

  if (m.emissive.intensity > 0) {
    mat.emissive = new Color(m.emissive.color);
    mat.emissiveIntensity = m.emissive.intensity;
    const em = resolve(m.emissive.map);
    if (em) mat.emissiveMap = em;
  }

  if (isGlass) {
    /* 玻璃的反射主要来自 IBL：抬高一点才看得见"一层反光"（默认 1.0 太素） */
    mat.envMapIntensity = 1.6;
    /* 薄玻璃默认不投影：否则窗玻璃会在地板上压出一块实心黑影（验收 #16）。
       buildScene 会读这个标记，把 castShadow 压掉，并记进 h3dMatNoShadow，
       免得 setRender 换档时又把它打开。
       `blockLight` 勾上 = 取消这条否决：玻璃在阴影贴图里按不透明遮挡体渲染，
       投影灯的直射光穿不过去（实心黑影，不是半透明）。半球光 / IBL / 没开
       `shadow` 的灯不走阴影贴图，挡不住 —— 见 IRMaterial.blockLight。 */
    mat.userData.h3dNoShadow = !m.blockLight;
  }

  /* 逐实例参数的开关：走自己的 define，别用 three 的 USE_INSTANCING
     （那个只在顶点着色器前缀里定义，片元里拿不到） */
  if (instanced) mat.defines = { ...(mat.defines ?? {}), H3D_INSTANCED: '' };
  if (isGlass) mat.defines = { ...(mat.defines ?? {}), H3D_GLASS: '' };

  /* 三层注入：
     - surface：UV 空间图案（只有声明了基底才有）
     - pattern：米制拼缝 / 纹样（板条、方砖、条纹、方格），有基底时常驻
     - detail：世界空间微起伏（整体凹凸）。强度 = 类别预设（或 IR 覆盖）× unevenness.amount；
       §8.8 的 unevenness* 就是这一层的倍率/旋转/强度。

     整体凹凸按**类别**取预设（`bases.ts` 的 detailPreset）：木用 scene 那套拉长的丝状噪声，
     石/金属/涂料共用同一套等向砂粒，织物与透明**没有这一层**（织物的高频结构由基底内核
     自己给，再叠一层世界空间噪声只会糊出一层"脏"）。 */
  const un = m.unevenness;
  const dPreset = detailPreset(base);
  const dScale = m.bumpExplicit.scale ? m.bump.scale : (dPreset?.scale ?? m.bump.scale);
  const dBase = dPreset
    ? (m.bumpExplicit.amount ? m.bump.amount : dPreset.amount)
    : (m.bumpExplicit.amount ? m.bump.amount : 0);
  const dAspect = m.bumpExplicit.aspect ? m.bump.aspect : (dPreset?.aspect ?? m.bump.aspect);
  const detailAmount = dBase * (un.amount ?? 1);
  const injected = applyExtensions(mat, {
    instanced,
    glass: isGlass,
    uvBox: uvBoxed,
    uvMeters,
    baked,
    surface: wantsSurface
      ? {
          base: m.base,
          size: sf?.size ?? [1, 1],
          colors: sf?.colors?.length ? sf.colors : [],
          params: sf?.params?.length ? sf.params : [],
          seed: sf?.seed ?? 0,
          /* 基底自己的微起伏**不受** bump.amount 影响：烘焙路径的法线强度只有
             `base.bump`（见上面 bake 的调用），解析式这边必须同一个口径，
             否则"有 WebGL / 没 WebGL"两条路画出来的浮雕会不一样深。 */
          bump: 1,
          texScale: tx.scale,
          texRotation: tx.rotation,
          roughnessOffset: base && m.roughnessExplicit
            ? Math.max(-1, Math.min(1, m.roughness - (base.roughness ?? 1)))
            : 0,
          uvMeters,
        }
      : null,
    pattern: m.pattern,
    patternAmount: m.patternAmount,
    /* 玻璃表面要么光、要么磨砂（磨砂走 roughness，IBL 反射被糊开），
       不该有世界空间的凹凸颗粒 —— 那不是玻璃，是毛玻璃纱窗 */
    detail: !isGlass && dPreset !== null && detailAmount > 0
      ? {
          scale: dScale * (un.scale ?? 1),
          amount: Math.min(4, detailAmount),
          aspect: dAspect,
          /* 旋转是勾选项：90° = 把噪声体绕竖直轴转过来（木纹的丝状方向随之换向） */
          rotation: un.rotate90 ? Math.PI / 2 : 0,
          /* 基准另存一份：patch 的倍率乘它，存盘重开后拖滑杆不会叠乘 */
          base: { scale: dScale, amount: dBase },
        }
      : null,
  });
  /* 没有任何程序化层、但要在实例组里用的材质（例如 GLB 原材质）：
     用轻量注入补上 aSurf。两条路径互斥，不会出现两个 onBeforeCompile 互相覆盖。 */
  if (!injected && instanced) applyInstanceParams(mat);
  return mat;
}
