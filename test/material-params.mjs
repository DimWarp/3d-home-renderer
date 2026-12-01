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
  'unevennessScale', 'unevennessRotation', 'unevennessAmount',
  'overlayTexture', 'overlayScale', 'overlayStrength',
  'clearcoat', 'clearcoatRoughness',
  'transmission', 'thickness', 'attenuationColor', 'ior',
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
        unevenness: { scale: 2, rotation: 90, amount: 0.5 },
        overlay: { texture: 'stripe', scale: 2, strength: 60 },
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
  assert.equal(Math.round((m.unevenness.rotation * 180) / Math.PI), 90);
  assert.equal(m.pattern.kind, 'stripe');
  assert.equal(m.patternAmount, 0.6);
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
      overlayTexture: 'stripe', overlayScale: 2, overlayStrength: 50,
      unevennessScale: 1.5, unevennessRotation: 30, unevennessAmount: 0.5,
      textureScale: 1, textureRotation: 0,
    },
  }], () => {});
  assert.deepEqual(warnings, []);
  assert.equal(built.rebuilds, rebuilds, '写参数不该重建场景');
  assert.equal(built.objects.get('b'), mesh, '网格拓扑不该变');

  assert.equal(handle.uniforms.uPatKind.value, 2, 'stripe 的 kind 码是 2');
  assert.equal(handle.uniforms.uPatAmt.value, 0.5, '强度 50% → 0.5');
  assert.equal(Math.round(handle.uniforms.uPatCell.value.x), 8, 'stripe 4m × 2');
  assert.equal(handle.uniforms.uDetRot.value.toFixed(3), (Math.PI / 6).toFixed(3));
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
