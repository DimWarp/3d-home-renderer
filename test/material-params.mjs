/**
 * §8.8 参数面：内置材质迁移后，每个基底的**可调参数**必须由六类 × 27 项的
 * 「有/无」矩阵裁剪而来（docs/architecture.md 第 697 行那张表）。
 *
 * 这组测试守三件事：
 *   1. 矩阵本身对得上（织物没有清漆、金属没有柔光、透明没有贴图旋转……）；
 *   2. 每个参数都有 IR 落点，能被 normalize 收下、能被 patch 写到；
 *   3. 写参数不重建场景（rebuilds / 网格拓扑不变），物理属性的跨 0 才重编译。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Float32BufferAttribute, MeshPhysicalMaterial, MeshStandardMaterial } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { HomeRenderer } = await import(pathToFileURL(path.join(ROOT, 'dist/index.js')).href);
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyPatch } = await import(pathToFileURL(path.join(ROOT, 'dist/build/patch.js')).href);
const { MATERIAL_PARAM_DEFS } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/params.js')).href);
/** 板条的出厂参数：这两条测的是"回退到默认"，具体数值由 describe 那条测试钉住 */
const { OVERLAY_DEFAULT } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/pattern.js')).href);
const PLANK = OVERLAY_DEFAULT.plank;

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const geo = () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(90), 3));
  g.setIndex(Array.from({ length: 30 }, (_, i) => i));
  return g;
};

const builtFor = (material) => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { box: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { m: material },
    items: [{ id: 'b', asset: 'box', matrix: identity(), materials: ['m'] }],
    lights: { slots: [] },
  });
  return buildScene(ir);
};

/** 不碰 WebGL 的 describe：构造会去拿 canvas，所以借一个假 target 走不到。直接读库内的 describe 逻辑 */
const describeOf = (opts = {}) => {
  /* describeRenderer 是纯函数，直接引它，避开 HomeRenderer 的 WebGL 依赖 */
  return import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href).then(({ describeRenderer }) => describeRenderer());
};

test('describe().materialParams：每个基底都有一份按类别裁剪的参数面', async () => {
  const d = await describeOf();
  const names = Object.keys(d.materialParams);
  assert.ok(names.length >= 20, `材质目录太少：${names.length}`);
  for (const n of ['oak', 'walnut', 'concrete', 'terrazzo', 'marble', 'linen', 'boucle', 'velvet',
    'leather', 'felt', 'rug', 'paint', 'limewash', 'metal', 'glass']) {
    assert.ok(d.materialParams[n], `materialParams 缺 ${n}`);
  }
  /* 表上的 27 项都在矩阵里 */
  assert.equal(Object.keys(d.materialParamMatrix).length, OBJECT_KEYS.length);
});

const OBJECT_KEYS = [
  'color', 'metalness', 'roughness', 'emissive.intensity', 'emissive.color',
  'textureScale', 'textureRotation', 'normalScale',
  'unevennessScale', 'unevennessRotate90', 'unevennessAmount',
  'overlayTexture', 'overlayRotate', 'overlayStrength',
  'clearcoat', 'clearcoatRoughness',
  'transmission', 'thickness', 'attenuationColor', 'ior', 'blockLight',
  'sheen', 'sheenColor', 'sheenRoughness',
  'anisotropy', 'anisotropyRotation',
  'specularIntensity', 'specularColor',
];

test('无基底材质（GLB 原材质）的参数面只给能用的那几项', async () => {
  const d = await describeOf();
  const irs = new Set(d.fileMaterialParams.map((p) => p.ir));
  for (const k of ['color', 'roughness', 'metalness', 'textureScale', 'textureRotation', 'normalScale']) {
    assert.ok(irs.has(k), `fileMaterialParams 缺 ${k}`);
  }
  for (const k of ['clearcoat', 'sheen', 'overlayTexture', 'unevennessScale', 'transmission']) {
    assert.equal(irs.has(k), false, `无基底材质不该有 ${k}`);
  }
});

test('矩阵：六类的「有/无」与 §8.8 表格一致', async () => {
  const d = await describeOf();
  const keys = (base) => new Set(d.materialParams[base].map((p) => p.ir));

  /* 木：有清漆、有柔光、有镜面；没有金属度、没有透射 */
  const wood = keys('oak');
  for (const k of ['clearcoat', 'clearcoatRoughness', 'sheen', 'sheenColor', 'sheenRoughness',
    'specularIntensity', 'specularColor', 'textureScale', 'textureRotation', 'normalScale']) {
    assert.ok(wood.has(k), `木缺 ${k}`);
  }
  for (const k of ['metalness', 'transmission', 'thickness', 'ior']) {
    assert.equal(wood.has(k), false, `木不该有 ${k}`);
  }

  /* 石：有清漆、有镜面；没有柔光、没有金属度 */
  const stone = keys('marble');
  assert.ok(stone.has('clearcoat'));
  assert.ok(stone.has('specularIntensity'));
  assert.equal(stone.has('sheen'), false, '石不该有柔光');
  assert.equal(stone.has('anisotropy'), false);

  /* 金属：有金属度与各向异性；没有柔光、没有镜面（金属的反射由金属度给） */
  const metal = keys('metal');
  assert.ok(metal.has('metalness'));
  assert.ok(metal.has('anisotropy'));
  assert.ok(metal.has('anisotropyRotation'));
  assert.equal(metal.has('sheen'), false, '金属不该有柔光');
  assert.equal(metal.has('specularIntensity'), false, '金属不该有镜面强度');

  /* 织物：有柔光、有镜面；没有清漆、没有金属度 */
  const fabric = keys('boucle');
  assert.ok(fabric.has('sheen'));
  assert.ok(fabric.has('sheenColor'));
  assert.ok(fabric.has('sheenRoughness'));
  assert.equal(fabric.has('clearcoat'), false, '织物不该有清漆');
  assert.equal(fabric.has('metalness'), false);

  /* 涂料：有清漆、有自发光、有镜面；没有柔光、没有金属度 */
  const paint = keys('limewash');
  assert.ok(paint.has('clearcoat'));
  assert.ok(paint.has('emissive.intensity'));
  assert.equal(paint.has('sheen'), false);

  /* 透明：有透射四项；没有贴图缩放/旋转、没有金属度、没有柔光 */
  const glass = keys('glass');
  for (const k of ['transmission', 'thickness', 'attenuationColor', 'ior', 'specularIntensity']) {
    assert.ok(glass.has(k), `透明缺 ${k}`);
  }
  for (const k of ['textureScale', 'textureRotation', 'metalness', 'sheen', 'clearcoat']) {
    assert.equal(glass.has(k), false, `透明不该有 ${k}`);
  }

  /* 每一项的默认值都在自己的范围内 */
  for (const [name, list] of Object.entries(d.materialParams)) {
    for (const p of list) {
      if (p.min !== undefined) assert.ok(p.def >= p.min, `${name}.${p.key} 默认值小于下限`);
      if (p.max !== undefined) assert.ok(p.def <= p.max, `${name}.${p.key} 默认值大于上限`);
    }
  }
});

test('每一项参数都有 IR 落点：normalize 收下、不告警', () => {
  const { ir, warnings } = normalizeIR({
    version: 1,
    assets: {},
    materials: {
      white: {
        base: 'oak',
        pbr: {
          color: '#ffeedd',
          metalness: 0.2,
          roughness: 0.4,
          emissive: { color: '#112233', intensity: 2 },
          textureScale: 2,
          textureRotation: 90,
          clearcoat: 0.4,
          clearcoatRoughness: 0.2,
          sheen: 0.3,
          sheenColor: '#ff8866',
          sheenRoughness: 0.4,
          anisotropy: 0.5,
          anisotropyRotation: 45,
          specularIntensity: 0.7,
          specularColor: '#dddddd',
          transmission: 0.2,
          thickness: 0.1,
          attenuationColor: '#aabbcc',
          ior: 1.6,
        },
        unevenness: { scale: 2, rotate90: true, amount: 0.5 },
        overlay: { texture: 'stripe', strength: 60 },
      },
    },
    items: [],
  });
  assert.deepEqual(warnings.filter((w) => w.code !== 'LIGHTS_EMPTY'), []);
  const m = ir.materials.get('white');
  assert.equal(m.texture.scale, 2);
  assert.equal(Math.round((m.texture.rotation * 180) / Math.PI), 90);
  assert.equal(m.physical.clearcoat, 0.4);
  assert.equal(m.physical.sheen, 0.3);
  assert.equal(Math.round((m.physical.anisotropyRotation * 180) / Math.PI), 45);
  assert.equal(m.physical.transmission, 0.2);
  assert.equal(m.unevenness.amount, 0.5);
  assert.equal(m.unevenness.rotate90, true, '整体凹凸旋转是 90° 勾选');
  assert.equal(m.pattern.kind, 'stripe');
  assert.equal(m.patternAmount, 0.6);
  /* 条纹的"格子"只有条带宽一个维度：沿 v 一个周期 16cm（不再是 4m） */
  assert.deepEqual(m.pattern.cell, [4, 0.16]);
  assert.equal(m.pattern.rotate, false, '整层姿态默认关');
  assert.equal(m.pattern.pose, 'none', '每格姿态默认「无」');
});

test('内建材质是 physical（否则 clearcoat/透射的 patch 会静默无效）；纯数据材质仍是 standard', () => {
  for (const base of ['concrete', 'marble', 'oak', 'boucle', 'metal', 'glass']) {
    const built = builtFor({ base });
    assert.ok(built.objects.get('b').material instanceof MeshPhysicalMaterial, `${base} 应该是 physical`);
  }
  /* 没有基底、没有 surface 的纯数据材质（GLB 原材质那种）：standard */
  const std = builtFor({ pbr: { color: '#cccccc', roughness: 0.9 } });
  assert.ok(std.objects.get('b').material instanceof MeshStandardMaterial);
  assert.equal(std.objects.get('b').material instanceof MeshPhysicalMaterial, false);

  /* 出厂值来自材质目录：木器 legacy 的 cc=.30，织物 sheen=.25 */
  const wood = builtFor({ base: 'oak' });
  assert.equal(wood.objects.get('b').material.clearcoat, 0.3);
  const fabric = builtFor({ base: 'boucle' });
  assert.equal(fabric.objects.get('b').material.sheen, 0.25);
});

test('patch 写 §8.8 参数：只改 uniform / 属性，不重建场景', () => {
  const built = builtFor({ base: 'oak', surface: { colors: ['#c99a62'] } });
  const mesh = built.objects.get('b');
  const mat = mesh.material;
  const handle = mat.userData.h3d;
  assert.ok(handle, '有基底的材质应该有 patch 句柄');

  const rebuilds = built.rebuilds;
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0,
    params: {
      overlayTexture: 'stripe', overlayStrength: 50,
      unevennessScale: 1.5, unevennessRotate90: true, unevennessAmount: 0.5,
      textureScale: 1, textureRotation: 0,
    },
  }], () => {});
  assert.deepEqual(warnings, []);
  assert.equal(built.rebuilds, rebuilds, '写参数不该重建场景');
  assert.equal(built.objects.get('b'), mesh, '网格拓扑不该变');

  assert.equal(handle.uniforms.uPatKind.value, 2, 'stripe 的 kind 码是 2');
  assert.equal(handle.uniforms.uPatAmt.value, 0.5, '强度 50% → 0.5');
  assert.deepEqual(
    [handle.uniforms.uPatCell.value.x, handle.uniforms.uPatCell.value.y], [4, 0.16],
    '条纹的周期是条带宽（沿 v），不是 4m',
  );
  assert.equal(handle.uniforms.uDetRot.value.toFixed(3), (Math.PI / 2).toFixed(3),
    '90° 勾选要落成 π/2（滑杆时代这里写的是 30° → π/6）');
});

test('pbr.roughness:1 视为"没写"（glTF 缺省），不会把有基底的料顶到最糙', () => {
  const built = builtFor({ base: 'oak', pbr: { roughness: 1 } });
  const h = built.objects.get('b').material.userData.h3d;
  assert.equal(h.uniforms.uRoughAdd.value, 0);
});

test('贴图缩放 / 旋转：写进 UV 变换的 uniform（不重建、不改材质）', () => {
  const built = builtFor({ base: 'oak' });
  const mat = built.objects.get('b').material;
  const h = mat.userData.h3d;
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { textureScale: 2, textureRotation: 90 },
  }], () => {});
  assert.deepEqual(warnings, []);
  assert.equal(h.uniforms.uTexScale.value, 2);
  assert.equal(h.uniforms.uTexRot.value.toFixed(4), (Math.PI / 2).toFixed(4));
  /* 材质本身不变（只改 uniform），所以不用重编译 */
  assert.equal(built.objects.get('b').material, mat);
});

test('patch 粗糙度：写的是「绝对值 − 基底出厂值」的偏移，基底曲线保留', () => {
  const built = builtFor({ base: 'oak' });
  const h = built.objects.get('b').material.userData.h3d;
  assert.equal(h.uniforms.uRoughAdd.value, 0, '没写 pbr.roughness 时不该偏移');
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { roughness: 0.9 },
  }], () => {});
  assert.deepEqual(warnings, []);
  /* 橡木出厂 0.46 → 目标 0.9，偏移 +0.44 */
  assert.equal(Number(h.uniforms.uRoughAdd.value.toFixed(3)), 0.44);
});

test('patch 关掉纹样：uPatAmt 归零（层常驻，所以不重编译）', () => {
  const built = builtFor({ base: 'oak', overlay: { texture: 'checker', strength: 80 } });
  const mat = built.objects.get('b').material;
  const h = mat.userData.h3d;
  assert.equal(h.uniforms.uPatAmt.value, 0.8);
  const warnings = applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'none' } }], () => {});
  assert.deepEqual(warnings, []);
  assert.equal(h.uniforms.uPatAmt.value, 0);
});

/* ── 纹样层：从"原本没有"到"有"必须写全套 ───────────────────────────────
 * 回归的是"选了纹样但画面没反应"：layer 常驻，参数是一组 uniform，
 * 只写 kind/cell 会让新开的纹样沿用空值（1mm 缝、缝深 0 → 完全不可见）。
 * 只有自带 pattern 的地板看起来正常，这就是这个 bug 的迷惑之处。 */
test('换纹样写的是**全套**工艺参数，不是只改 kind 与格子', () => {
  const built = builtFor({ base: 'plaster' });
  const h = built.objects.get('b').material.userData.h3d;
  /* 出厂没有纹样：层在（uPatAmt=0），参数是"空纹样" */
  assert.equal(h.uniforms.uPatAmt.value, 0);
  assert.equal(h.overlay, null);

  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'plank' },
  }], () => {});
  assert.deepEqual(warnings, []);

  const u = h.uniforms;
  assert.equal(u.uPatAmt.value, 1, '强度没抬起来');
  assert.equal(u.uPatKind.value, 0, 'plank 的 kind 码是 0');
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [1, 0.15], '格子不是板条的出厂格子');
  assert.equal(u.uPatP.value.z, 0.0055, '缝宽还是空纹样的 1mm（画面因此不可见）');
  assert.equal(u.uPatP.value.w, 0.58, '缝深还是 0（缝色根本混不进去）');
  assert.equal(u.uPatTint.value, 0.12, '每块色差没写');
  assert.equal(u.uPatColor.value.getHexString(), '2a1a0e', '缝色没写');
  assert.deepEqual(h.overlay, { kind: 'plank', strength: 1, tuning: {} });
});

test('纹样姿态：整层 90° 一个开关；每格姿态是**三选一下拉**（互斥），落到同一个 uniform', () => {
  const built = builtFor({ base: 'concrete' });
  const h = built.objects.get('b').material.userData.h3d;
  const u = h.uniforms;
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'tile' },
  }], () => {});
  assert.equal(u.uPatRot.value, 0, '出厂不该开着整层旋转');
  assert.equal(u.uPatPose.value, 0, '出厂姿态应该是「无」');

  /* 三选一：改一个就整体替换，不存在"两个同时开着"的状态 */
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayRotate: true, overlayPose: 'mirror' },
  }], () => {});
  assert.equal(u.uPatRot.value, 1, '整层旋转没写');
  assert.equal(u.uPatPose.value, 1, '随机镜像没写');

  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'rotate4' } }], () => {});
  assert.equal(u.uPatPose.value, 2, '随机旋转没写（方砖是正方形，该生效）');

  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'tileRotate' } }], () => {});
  assert.equal(u.uPatPose.value, 3, '棋盘格错位旋转没写（方砖 + 正方形格）');

  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'none' } }], () => {});
  assert.equal(u.uPatPose.value, 0, '选「无」要能把姿态关掉');

  /* 只动强度：姿态与格子都不许跳回出厂值 */
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'mirror' } }], () => {});
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayStrength: 40 } }], () => {});
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [0.6, 0.6], '只动强度，格子变了');
  assert.equal(u.uPatRot.value, 1, '只动强度，整层旋转被重置了');
  assert.equal(u.uPatPose.value, 1, '只动强度，姿态被重置了');
  assert.equal(Number(u.uPatAmt.value.toFixed(2)), 0.4);

  /* 窄条转 90° 尺寸不守恒：板条上转向类姿态要被挡住（UI 也不给这两个值） */
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'plank', overlayPose: 'rotate4' },
  }], () => {});
  assert.equal(u.uPatPose.value, 0, '板条不是正方形，随机转向必须挡住');
  /* 回到板条的出厂格子（默认值本身在 describe 那条测试里钉住，这里只验"回退到默认"） */
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [...PLANK.cell]);
  /* 板条上镜像仍成立 */
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'mirror' } }], () => {});
  assert.equal(u.uPatPose.value, 1, '板条支持随机镜像');
});

test('人字拼「跟随旋转」：落成 pose code 4；其它种类上给这个值被挡住', () => {
  const built = builtFor({ base: 'oak' });
  const h = built.objects.get('b').material.userData.h3d;
  const u = h.uniforms;
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0,
    params: { overlayTexture: 'herringbone', overlayLength: 0.6, overlayWidth: 0.12 },
  }], () => {});
  assert.equal(u.uPatPose.value, 0, '出厂是「无」');
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'followRotate' } }], () => {});
  assert.equal(u.uPatPose.value, 4, '跟随旋转没落到 uniform');
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayPose: 'followRotate90' } }], () => {});
  assert.equal(u.uPatPose.value, 5, '跟随旋转 90° 没落到 uniform');
  /* 非人字拼只认自己的枚举：跟随旋转必须被挡住 */
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'tile', overlayPose: 'followRotate' },
  }], () => {});
  assert.equal(u.uPatPose.value, 0, '方砖不该接受「跟随旋转」');
  /* 人字拼也不接受方砖的镜像/随机转向 */
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'herringbone', overlayPose: 'mirror' },
  }], () => {});
  assert.equal(u.uPatPose.value, 0, '人字拼不该接受随机镜像');
});

test('无基底材质上写纹样：给明确 warning，不再静默丢弃', () => {
  const built = builtFor({ pbr: { color: '#353b45', roughness: 0.4 } });
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'plank', clearcoat: 0.3 },
  }], () => {});
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'PATCH_PARAM_UNSUPPORTED');
  assert.match(warnings[0].message, /overlayTexture/);
  assert.match(warnings[0].message, /clearcoat/);
});

test('兜底基底 generic：参数面与"无基底"一致（没有纹样/整体凹凸/物理属性）', async () => {
  const d = await describeOf();
  const generic = new Set(d.materialParams.generic.map((p) => p.ir));
  const file = new Set(d.fileMaterialParams.map((p) => p.ir));
  assert.deepEqual([...generic].sort(), [...file].sort(), 'generic 与文件材质的可调项应该一样');
  for (const k of ['overlayTexture', 'overlayRotate', 'overlayStrength',
    'unevennessScale', 'unevennessAmount', 'clearcoat', 'sheen', 'transmission', 'anisotropy']) {
    assert.equal(generic.has(k), false, `generic 不该露出 ${k}（实物是平色 PBR，点了没反应）`);
  }
  /* 六类基底照旧按矩阵给（generic 不是"第七类"） */
  assert.ok(new Set(d.materialParams.paint.map((p) => p.ir)).has('overlayTexture'));
  assert.equal(Object.keys(d.materialParamMatrix).length, OBJECT_KEYS.length);
});

test('老场景只写 pattern：归一化后也能读到纹样状态（面板不再说"无"）', () => {
  const mk = (material) => normalizeIR({
    version: 1, assets: {}, materials: { m: material }, items: [],
  }).ir.materials.get('m');

  /* 只写工艺级 pattern 的地板：overlay 按它反推 */
  const legacy = mk({ base: 'oak', pattern: { kind: 'plank', cell: [1.9, 0.4] } });
  assert.equal(legacy.overlay.texture, 'plank');
  assert.equal(legacy.overlay.strength, 100);
  assert.equal(legacy.patternAmount, 1);
  /* 逐项值也要带出来：面板显示的是画面里那条缝，不是出厂值 */
  assert.deepEqual(
    [legacy.overlay.seam, legacy.overlay.depth, legacy.overlay.color],
    [0.0055, 0.58, '#2a1a0e'],
  );
  assert.deepEqual([legacy.overlay.length, legacy.overlay.width], [1.9, 0.4]);
  assert.equal(legacy.overlay.stagger, 'random');

  /* 产品级 overlay 优先，并按出厂格子重建 pattern */
  const product = mk({ base: 'oak', overlay: { texture: 'tile', strength: 60 } });
  assert.deepEqual(product.overlay, { texture: 'tile', strength: 60 });
  assert.deepEqual(product.pattern.cell, [0.6, 0.6]);
  assert.equal(product.patternAmount, 0.6);

  /* 姿态跟着 overlay 走：整层 90° 是独立勾选，每格姿态是互斥的一个值 */
  const posed = mk({
    base: 'oak',
    overlay: { texture: 'tile', strength: 80, rotate: true, pose: 'tileRotate' },
  });
  assert.equal(posed.pattern.rotate, true);
  assert.equal(posed.pattern.pose, 'tileRotate');
  assert.deepEqual(posed.overlay, {
    texture: 'tile', strength: 80, rotate: true, pose: 'tileRotate',
  });

  /* 显式 none：这一层关掉，overlay 记成 none（面板显示"无"，画面也确实没有） */
  const none = mk({ base: 'oak', pattern: { kind: 'plank', cell: [1.9, 0.4] }, overlay: { texture: 'none' } });
  assert.equal(none.pattern, null);
  assert.deepEqual(none.overlay, { texture: 'none', strength: 0 });
  assert.equal(none.patternAmount, 0);
});

/* ── 纹样层逐项参数（legacy 面板的「纹 · xx」那一组）─────────────────────
 * 这一组的意义：一个"板条"下拉不够用 —— 缝多宽、板多大、错缝怎么错都是real参数。
 * 守两件事：
 *   ① 每一项都能单独改、且**不牵动**别的项（拖缝宽不该把板长重置）；
 *   ② 换种类等于换一套参数（legacy 也是这个语义），否则从板条切到方砖会带着
 *      1.9m 的板长去铺砖。 */
const plyFloor = () => {
  const built = builtFor({ base: 'plaster' });
  const h = built.objects.get('b').material.userData.h3d;
  return { built, h, u: h.uniforms };
};

test('纹样逐项：缝宽/缝深/色差/缝色各写各的，互不重置', () => {
  const { built, h, u } = plyFloor();
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'plank' } }], () => {});
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0,
    params: { overlaySeam: 0.012, overlayDepth: 0.3, overlayTint: 0.25, overlayColor: '#123456' },
  }], () => {});

  assert.equal(u.uPatP.value.z, 0.012, '缝宽没写进去');
  assert.equal(u.uPatP.value.w, 0.3, '缝深没写进去');
  assert.equal(u.uPatTint.value, 0.25, '每块色差没写进去');
  assert.equal(u.uPatColor.value.getHexString(), '123456', '缝色没写进去');
  /* 同一个 kind 里只改一项：其它项保持上一次的值，不回到出厂 */
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlaySeam: 0.008 } }], () => {});
  assert.equal(u.uPatP.value.z, 0.008);
  assert.equal(u.uPatP.value.w, 0.3, '只改缝宽，缝深被重置了');
  assert.equal(u.uPatTint.value, 0.25, '只改缝宽，色差被重置了');
  assert.deepEqual(h.overlay.tuning, {
    seam: 0.008, depth: 0.3, tint: 0.25, color: '#123456',
  });
});

test('纹样逐项：板长/板宽就是米制绝对值（没有倍率层）', () => {
  const { built, u } = plyFloor();
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'plank', overlayLength: 1.2, overlayWidth: 0.2 },
  }], () => {});
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [1.2, 0.2]);
  /* 再改板长：直接就是新值，不会乘上什么倍率 */
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayLength: 2.4 } }], () => {});
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [2.4, 0.2], '板长被倍率改掉了');
});

test('纹样逐项：条纹的条带宽落到格子的 v 轴（不是 4m 一个周期）', () => {
  const { built, u } = plyFloor();
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'stripe', overlayBand: 0.33 },
  }], () => {});
  assert.equal(Number(u.uPatCell.value.y.toFixed(2)), 0.33, '条带宽没落进格子');
  /* 只改线宽：条带宽不能退回出厂值（条纹的尺寸只存在 band 一个键里） */
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlaySeam: 0.05 } }], () => {});
  assert.equal(Number(u.uPatCell.value.y.toFixed(2)), 0.33, '只改线宽，条带宽被重置了');
});

test('纹样逐项：错缝两种规则二选一（随机 / 每 N 行错开 D 个板长）', () => {
  const { built, u } = plyFloor();
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0,
    params: { overlayTexture: 'plank', overlayStagger: 'rows', overlayRows: 3, overlayDist: 1 },
  }], () => {});
  assert.equal(u.uPatP.value.y, 0, '规则模式不该留随机幅度');
  assert.equal(u.uPatP.value.x, 1, '错开距离没写');
  assert.equal(u.uPatRows.value, 3, '错位行数没写');

  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayStagger: 'random' } }], () => {});
  assert.equal(u.uPatP.value.y, 1, '随机模式是满幅相位（1 = 每行独立一个板长）');
});

test('纹样逐项：换种类 = 换一套参数（板长不会跟着到方砖上）', () => {
  const { built, u } = plyFloor();
  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'plank', overlayLength: 3, overlaySeam: 0.02 },
  }], () => {});
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [3, PLANK.cell[1]]);

  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { overlayTexture: 'tile' } }], () => {});
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [0.6, 0.6], '方砖该用回自己的砖边');
  assert.equal(u.uPatP.value.z, 0.006, '方砖该用回自己的缝宽');
  assert.equal(u.uPatKind.value, 1);
});

test('每格姿态：一个枚举字段，存盘能读回；老数据的三个布尔仍认（互斥折算）', () => {
  const { ir, warnings } = normalizeIR({
    version: 1,
    assets: {},
    materials: {
      pose: { base: 'concrete', overlay: { texture: 'tile', strength: 100, pose: 'tileRotate' } },
      off: { base: 'concrete', overlay: { texture: 'tile', strength: 100 } },
      /* 老数据：三个布尔同时写着（合法数据不该这样，但历史 JSON 可能有） */
      legacy: { base: 'concrete', overlay: { texture: 'tile', strength: 100, mirror: true, rotate4: true, tileRotate: true } },
    },
    items: [],
    lights: { slots: [] },
  });
  assert.deepEqual(warnings.filter((w) => w.code !== 'LIGHTS_EMPTY'), []);
  assert.equal(ir.materials.get('pose').pattern.pose, 'tileRotate');
  assert.equal(ir.materials.get('pose').overlay.pose, 'tileRotate', '产品级 overlay 要能读回这一项（面板/存盘靠它）');
  assert.equal(ir.materials.get('off').pattern.pose, 'none');
  /* 三个布尔同时真：按互斥优先级折成一条（tileRotate > rotate4 > mirror） */
  assert.equal(ir.materials.get('legacy').pattern.pose, 'tileRotate');
  assert.equal(ir.materials.get('legacy').overlay.pose, 'tileRotate');
});

test('人字拼：选它能落到 kind=4，板长/板宽进格子，且没有姿态', () => {
  const built = builtFor({ base: 'oak' });
  const h = built.objects.get('b').material.userData.h3d;
  const u = h.uniforms;
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0,
    params: { overlayTexture: 'herringbone', overlayLength: 0.6, overlayWidth: 0.12 },
  }], () => {});
  assert.deepEqual(warnings, []);
  assert.equal(u.uPatKind.value, 4, 'herringbone 的 kind 码是 4');
  assert.deepEqual([u.uPatCell.value.x, u.uPatCell.value.y], [0.6, 0.12]);
  assert.equal(u.uPatPose.value, 0, '人字拼不该有每格姿态');
});

test('纹样逐项：每种纹样的参数面来自 describe().overlayParams（按种类裁剪）', async () => {
  const d = await describeOf();
  const irs = (k) => new Set(d.overlayParams[k].map((p) => p.ir));
  assert.ok(irs('plank').has('overlayLength') && irs('plank').has('overlayWidth'), '板条缺板长/板宽');
  assert.ok(irs('plank').has('overlayStagger') && irs('plank').has('overlayRows'), '板条缺错缝参数');
  /* 每格姿态是一个下拉（三选一），按种类列自己支持的取值 */
  const poseOf = (k) => d.overlayParams[k].find((p) => p.ir === 'overlayPose');
  assert.deepEqual(poseOf('plank').options, ['none', 'mirror'], '板条目前只有随机镜像');
  assert.deepEqual(poseOf('tile').options, ['none', 'mirror', 'rotate4', 'tileRotate'], '方砖三种姿态都要有');
  assert.equal(poseOf('stripe'), undefined, '条纹没有姿态');
  assert.equal(poseOf('checker'), undefined, '方格没有姿态');
  assert.equal(poseOf('tile').def, 'none', '姿态缺省是「无」');
  assert.equal(irs('tile').has('overlayRows'), false, '方砖不该出现错缝行数（齐缝铺）');
  assert.equal(irs('tile').has('overlayWidth'), false, '方砖是正方形，只该有一个边长');

  assert.ok(irs('stripe').has('overlayBand'), '条纹缺条带宽');
  assert.ok(irs('checker').has('overlayLength'), '方格缺边长');
  /* 人字拼：板长 + 板宽（长宽比要整数，否则铺不满） */
  assert.ok(irs('herringbone').has('overlayLength') && irs('herringbone').has('overlayWidth'),
    '人字拼缺板长/板宽');
  /* 人字拼的姿态只有「跟随旋转」：沿板长方向隔块转 90°（颜色/法线/整体凹凸一起转） */
  assert.deepEqual(poseOf('herringbone').options,
    ['none', 'followRotate', 'followRotate90'], '人字拼的姿态应该是 无 / 跟随旋转 / 跟随旋转 90°');
  for (const k of ['plank', 'tile', 'stripe', 'checker']) {
    for (const ir of ['overlaySeam', 'overlayDepth', 'overlayTint', 'overlayColor']) {
      assert.ok(irs(k).has(ir), `${k} 缺 ${ir}（缝的四个量是所有纹样共有的）`);
    }
  }
  /* 出厂值必须和 pattern.ts 的 OVERLAY_DEFAULT 一致，否则"没调过"显示的就是假数 */
  const vault = d.overlayDefault;
  for (const k of ['plank', 'tile', 'stripe', 'checker']) {
    for (const p of d.overlayParams[k]) {
      const key = { overlaySeam: 'seam', overlayDepth: 'depth', overlayTint: 'tint',
        overlayColor: 'color', overlayStagger: 'stagger', overlayRows: 'rows',
        overlayDist: 'dist', overlayPose: 'pose' }[p.ir];
      if (key) assert.equal(p.def, vault[k][key], `${k}.${p.ir} 的出厂值和 OVERLAY_DEFAULT 不一致`);
    }
  }
});

/* ── 整体凹凸：按类别取预设（木 = scene 的拉长丝，其它 = 同一套等向砂粒，织物没有）── */

const detOf = (built) => {
  const h = built.objects.get('b').material.userData.h3d;
  const u = h.uniforms;
  /* 判据是句柄上的 detail（uniform 一直在，值 0），不是 uniforms 有没有那个键 */
  return h.detail ? {
    scale: u.uDetScale.value,
    amount: u.uDetAmount.value,
    aspect: [u.uDetAspect.value.x, u.uDetAspect.value.y, u.uDetAspect.value.z],
    rot: u.uDetRot.value,
  } : null;
};

test('整体凹凸：没写 bump 时按类别取预设（木 30/.16/拉长，其它 24/.12/等向）', () => {
  const wood = detOf(builtFor({ base: 'oak' }));
  assert.ok(wood, '木应该有整体凹凸');
  assert.equal(wood.scale, 30);
  assert.equal(wood.amount, 0.16);
  assert.deepEqual(wood.aspect, [0.2, 1, 1], '木纹沿板长方向拉成丝（scene 的 WOOD_PATCH）');

  for (const base of ['marble', 'metal', 'paint']) {
    const g = detOf(builtFor({ base }));
    assert.ok(g, `${base} 应该有整体凹凸`);
    assert.equal(g.scale, 24, `${base} 该用通用那套频率`);
    assert.equal(g.amount, 0.12, `${base} 该用通用那套强度`);
    assert.deepEqual(g.aspect, [1, 1, 1], `${base} 不该被拉长`);
  }
});

test('整体凹凸：IR 里写了 bump 就按项覆盖，没写的项继续吃预设', () => {
  const only = detOf(builtFor({ base: 'oak', bump: { scale: 12 } }));
  assert.equal(only.scale, 12, 'scale 被覆盖');
  assert.equal(only.amount, 0.16, '没写的 amount 仍是木的预设');
  assert.deepEqual(only.aspect, [0.2, 1, 1], '没写的 aspect 仍是木的拉长');

  const off = detOf(builtFor({ base: 'oak', bump: { amount: 0 } }));
  assert.equal(off, null, 'amount 显式写 0 就是真的关掉（不是退回预设）');
});

test('整体凹凸：织物与透明没有这一层（参数面里也不出现）', async () => {
  for (const base of ['linen', 'boucle', 'velvet', 'rug', 'glass']) {
    assert.equal(detOf(builtFor({ base })), null, `${base} 不该有整体凹凸`);
  }
  /* 织物就算在 IR 里写了 bump，也不建这一层，并且要告警（别让调用者以为调了没反应） */
  const { ir, warnings } = normalizeIR({
    version: 1,
    assets: { box: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { m: { base: 'boucle', bump: { scale: 85, amount: 0.12 } } },
    items: [{ id: 'b', asset: 'box', matrix: identity(), materials: ['m'] }],
    lights: { slots: [] },
  });
  assert.equal(ir.materials.get('m').bump.amount, 0.12, 'IR 原样保留（调用者说了什么就存什么）');
  assert.ok(warnings.some((w) => w.code === 'MAT_BUMP_IGNORED'), '织物上的 bump 要给 warning');

  const d = await describeOf();
  for (const base of ['linen', 'boucle', 'rug']) {
    const irs = new Set(d.materialParams[base].map((p) => p.ir));
    for (const k of ['unevennessScale', 'unevennessRotate90', 'unevennessAmount']) {
      assert.equal(irs.has(k), false, `织物的参数面不该有 ${k}`);
    }
  }
  const wood = new Set(d.materialParams.oak.map((p) => p.ir));
  assert.ok(wood.has('unevennessScale') && wood.has('unevennessAmount'), '木仍然有整体凹凸');
});

test('整体凹凸：织物上写 unevenness 参数给一条明确 warning，不静默', () => {
  const built = builtFor({ base: 'linen' });
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0,
    params: { unevennessScale: 2, unevennessAmount: 1.5 },
  }], () => {});
  assert.equal(warnings.length, 1, `一次补丁只该报一条，实际 ${warnings.length}`);
  assert.equal(warnings[0].code, 'PATCH_PARAM_UNSUPPORTED');
  assert.match(warnings[0].message, /整体凹凸/);
});

test('贴图缩放不再影响纹样层：纹样走不含 texScale 的 uv，基底才吃缩放', () => {
  const built = builtFor({ base: 'oak', pattern: { kind: 'plank', cell: [1.9, 0.4] } });
  const mat = built.objects.get('b').material;
  const shader = {
    uniforms: {},
    vertexShader: '#include <common>\n#include <begin_vertex>',
    fragmentShader: '#include <common>\n#include <color_fragment>'
      + '\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>\n#include <metalnessmap_fragment>',
  };
  mat.onBeforeCompile(shader);
  /* 资产 UV 分支：先换成米（× uUvMeters），再分两条 —— 基底吃缩放，纹样不吃。
     `uv:'box'` 的资产走另一条分支（uv1 本身就是米），见 test/uv-box.mjs */
  assert.match(shader.vertexShader, /vec2 h3dUvMet = h3dUvR \* uUvMeters;/,
    '资产 UV 要先换成米');
  assert.match(shader.vertexShader, /vUvM = h3dUvMet \* uTexScale;/,
    '基底 / 烘焙贴图要跟着贴图缩放');
  assert.match(shader.vertexShader, /vUvP = h3dUvMet;/,
    '纹样层不吃贴图缩放（板长/砖边是施工尺寸）');
  assert.match(shader.fragmentShader, /varying vec2 vUvP;/);
  assert.match(shader.fragmentShader, /h3dPattern\(vUvP,/,
    '纹样必须按 vUvP 求值，否则拖缩放时板缝会跟着一起放大');
  /* 镜像 / 转向的位移是纹样 q 空间的，加到吃过缩放的基底 uv 上要补一次缩放 */
  assert.match(shader.fragmentShader, /h3dPatDq \* uTexScale/);
});

test('整体凹凸：场景里存过倍率，重开后拖滑杆不叠乘（倍率乘基准，不乘当前值）', () => {
  const built = builtFor({ base: 'oak', unevenness: { amount: 2 } });
  const h = built.objects.get('b').material.userData.h3d;
  assert.ok(Math.abs(h.uniforms.uDetAmount.value - 0.32) < 1e-6, '2× 应是 .16×2=.32');

  applyPatch(built, [{
    op: 'materialParams', id: 'b', slot: 0, params: { unevennessAmount: 3 },
  }], () => {});
  assert.ok(Math.abs(h.uniforms.uDetAmount.value - 0.48) < 1e-6,
    `3× 应是 .16×3=.48（乘当前值会得到 .32×3=.96，实际 ${h.uniforms.uDetAmount.value}）`);
});

test('整体凹凸旋转：90° 勾选落到 π/2，勾/取消都不重建；旧 rotation 按最近的 90° 折算', async () => {
  const built = builtFor({ base: 'oak', unevenness: { rotate90: true } });
  const h = built.objects.get('b').material.userData.h3d;
  assert.ok(Math.abs(h.uniforms.uDetRot.value - Math.PI / 2) < 1e-6, '建材质时就该转 90°');

  const rebuilds = built.rebuilds;
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { unevennessRotate90: false } }], () => {});
  assert.equal(h.uniforms.uDetRot.value, 0, '取消勾选回到 0°');
  applyPatch(built, [{ op: 'materialParams', id: 'b', slot: 0, params: { unevennessRotate90: true } }], () => {});
  assert.equal(h.uniforms.uDetRot.value.toFixed(3), (Math.PI / 2).toFixed(3));
  assert.equal(built.rebuilds, rebuilds, '勾选项只写 uniform，不该重建');

  /* 面板 schema：bool，默认 false（不是 0~360 的滑杆了） */
  const d = await describeOf();
  const row = d.materialParams.oak.find((p) => p.ir === 'unevennessRotate90');
  assert.ok(row, '木的参数面缺 unevennessRotate90');
  assert.equal(row.type, 'bool');
  assert.equal(row.def, false);
  assert.equal(d.materialParams.oak.some((p) => p.ir === 'unevennessRotation'), false,
    '0~360 的滑杆项应该已经删掉');

  /* 旧场景写的是角度：90 的整数倍照常折算，不是整数倍时说一句（否则画面变了没人知道为什么） */
  const mk = (unevenness) => normalizeIR({
    version: 1, assets: {}, materials: { m: { base: 'oak', unevenness } }, items: [],
  });
  assert.equal(mk({ rotation: 270 }).ir.materials.get('m').unevenness.rotate90, true, '270° 等价于 90°');
  const snapped = mk({ rotation: 30 });
  assert.equal(snapped.ir.materials.get('m').unevenness.rotate90, false, '30° 按最近的 90°（0°）折算');
  assert.ok(snapped.warnings.some((w) => w.code === 'MAT_ROTATION_SNAPPED'), '非 90 整数倍要给 warning');
  const exact = mk({ rotation: 90 });
  assert.equal(exact.warnings.some((w) => w.code === 'MAT_ROTATION_SNAPPED'), false, '90° 本身不该告警');
});
