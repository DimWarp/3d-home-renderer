/**
 * M2-4 贴图通道：口径与所有权。
 *
 * 每条断言对应一条拍板过的规矩，改实现前先看这里为什么这么写：
 *   · `texture.size` 缺省**不推算** repeat（GLB 自带贴图按 UV 0~1 做的）
 *   · 给了 `size` 才按米平铺，而且**克隆** Texture —— 不去改调用者的原对象
 *   · 没声明的 colorSpace / wrap / anisotropy 一律不碰（GLTFLoader 已经设对）
 *   · `tint:'replace'` 压平颜色，连 `map` 一起丢掉，但不动 normal / orm
 *   · `orm` 一张图喂 ao / roughness / metalness 三槽
 *   · `normal.flipY` 落到 normalScale.y 取负
 *   · 所有权：setScene 移交，dispose 时连克隆带原图一起释放（含 image.close）
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Float32BufferAttribute, SRGBColorSpace, Texture } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { createTexturePool } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/texturePool.js')).href);

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** 假贴图：不碰 GPU，只验描述符落到哪儿 */
const fakeTex = (name = 't') => {
  const t = new Texture();
  t.name = name;
  t.disposed = 0;
  const origDispose = t.dispose.bind(t);
  t.dispose = () => { t.disposed++; origDispose(); };
  t.source.data = { width: 2, height: 2, close: () => { t.imageClosed = (t.imageClosed ?? 0) + 1; } };
  return t;
};

const geo = () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(30 * 3), 3));
  g.setIndex(Array.from({ length: 30 }, (_, i) => i));
  return g;
};

/** 一个小场景：一个物件一个槽，材质可换 */
const scene = (material, textures = {}, uvMeters = [1, 1]) => normalizeIR({
  version: 1,
  assets: { chair: { geometry: geo(), slots: 1, uvMeters } },
  materials: { m: material },
  textures,
  items: [{ id: 'c1', asset: 'chair', matrix: identity(), materials: ['m'] }],
});

const firstMat = (built) => {
  const mesh = built.objects.get('c1');
  return Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
};

test('贴图：map 缺省不推算 repeat，原图直接挂上', () => {
  const tex = fakeTex('base');
  const { ir } = scene({ map: 't1', pbr: { color: '#ffffff' } }, { t1: { source: tex } }, [2.1, 0.9]);
  const built = buildScene(ir);
  const mat = firstMat(built);
  assert.equal(mat.map, tex, '缺省 size 时应该直接用原图');
  assert.deepEqual(tex.repeat.toArray(), [1, 1], '缺省 size 时不该改 repeat');
  built.dispose();
  assert.equal(tex.disposed, 1, 'dispose 后原图应该被释放');
  assert.equal(tex.imageClosed, 1, 'KTX2 这类容器的 image 要 close');
});

test('贴图：给了 size 就按米平铺，并且克隆而不是改原图', () => {
  const tex = fakeTex('base');
  const { ir } = scene(
    { map: 't1', pbr: { color: '#ffffff' } },
    { t1: { source: tex, size: [0.5, 0.25] } },
    [2, 1],
  );
  const built = buildScene(ir);
  const mat = firstMat(built);
  assert.notEqual(mat.map, tex, '按米平铺必须用克隆，否则会改到别的材质');
  assert.deepEqual(mat.map.repeat.toArray(), [4, 4], 'repeat = uvMeters / size');
  assert.equal(mat.map.source, tex.source, '克隆要共享 source（GPU 上还是同一张图）');
  assert.deepEqual(tex.repeat.toArray(), [1, 1], '原图的 repeat 不该被动过');
  /* 克隆是池子自己 new 出来的，只能从实例上挂计数 */
  const clone = mat.map;
  let cloneDisposed = 0;
  const origDispose = clone.dispose.bind(clone);
  clone.dispose = () => { cloneDisposed++; origDispose(); };
  built.dispose();
  assert.equal(tex.disposed, 1, '原图要释放');
  assert.equal(cloneDisposed, 1, '克隆也要释放');
});

test('贴图：没声明的属性一律不碰', () => {
  const tex = fakeTex('base');
  tex.colorSpace = SRGBColorSpace;      // 假装是 GLTFLoader 设好的
  tex.anisotropy = 8;
  const { ir } = scene({ map: 't1', pbr: { color: '#ffffff' } }, { t1: { source: tex } });
  const built = buildScene(ir);
  firstMat(built);
  assert.equal(tex.colorSpace, SRGBColorSpace, '没声明 colorSpace 时不该覆盖加载器的结果');
  assert.equal(tex.anisotropy, 8, '没声明 aniso 时不该覆盖');
  built.dispose();
});

test('贴图：声明了就强制（色彩空间 / 包裹 / 各向异性 / channel）', () => {
  const tex = fakeTex('base');
  tex.channel = 1;                       // glTF 的 occlusion 常见设成 uv1
  const { ir } = scene(
    { map: 't1', pbr: { color: '#ffffff' } },
    { t1: { source: tex, colorSpace: 'linear', wrap: 'repeat', aniso: 4 } },
  );
  const built = buildScene(ir);
  firstMat(built);
  assert.equal(tex.colorSpace, 'srgb-linear');
  assert.equal(tex.anisotropy, 4);
  assert.equal(tex.channel, 0, '本库几何只有一套 uv，channel 缺省必须回 0，否则挂了等于没挂');
  built.dispose();
});

test('tint replace：纯色压平，map 丢掉，normal/orm 保留', () => {
  const base = fakeTex('base');
  const nrm = fakeTex('nrm');
  const orm = fakeTex('orm');
  const { ir } = scene(
    {
      map: 't1',
      pbr: {
        color: '#ffffff', tint: 'replace',
        normal: { map: 't2' }, orm: { map: 't3' },
      },
    },
    { t1: { source: base }, t2: { source: nrm }, t3: { source: orm } },
  );
  const built = buildScene(ir);
  const mat = firstMat(built);
  assert.equal(mat.map, null, 'replace 应该把颜色贴图丢掉');
  assert.equal(mat.normalMap?.name, 'nrm', 'replace 不该把凹凸也刷掉');
  assert.equal(mat.roughnessMap?.name, 'orm', 'replace 不该把粗糙度也刷掉');
  built.dispose();
});

test('orm：一张图喂 ao / roughness / metalness 三个槽', () => {
  const orm = fakeTex('orm');
  const { ir } = scene(
    { pbr: { color: '#ffffff', roughness: 0.8, metalness: 0.2, orm: { map: 't1', aoStrength: 0.5 } } },
    { t1: { source: orm } },
  );
  const built = buildScene(ir);
  const mat = firstMat(built);
  assert.equal(mat.aoMap, orm);
  assert.equal(mat.roughnessMap, orm);
  assert.equal(mat.metalnessMap, orm);
  assert.equal(mat.aoMapIntensity, 0.5);
  assert.equal(mat.roughness, 0.8, '有贴图时 roughness 退化成乘数，数值要保留');
  built.dispose();
});

test('normal.flipY → normalScale.y 取负', () => {
  const nrm = fakeTex('nrm');
  const { ir } = scene(
    { pbr: { color: '#ffffff', normal: { map: 't1', scale: 0.8, flipY: true } } },
    { t1: { source: nrm } },
  );
  const built = buildScene(ir);
  const mat = firstMat(built);
  assert.ok(Math.abs(mat.normalScale.x - 0.8) < 1e-9);
  assert.ok(Math.abs(mat.normalScale.y + 0.8) < 1e-9, 'DirectX 朝下的法线图要翻绿通道');
  built.dispose();
});

test('描述符坏数据：未知贴图 id 降级并告警，不抛', () => {
  const { ir, warnings } = scene({ map: 'nope', pbr: { color: '#ffffff' } });
  assert.ok(warnings.some((w) => w.code === 'TEX_MISSING'), '未知贴图 id 应该告警');
  assert.equal(ir.materials.get('m').map, null, '未知贴图 id 应该降级成没有');
  const built = buildScene(ir);
  assert.equal(firstMat(built).map, null);
  built.dispose();
});

test('贴图统计：count 反映持有几张（原图 + 克隆）', () => {
  const a = fakeTex('a');
  const b = fakeTex('b');
  const { ir } = scene(
    { map: 't1', pbr: { color: '#ffffff', normal: { map: 't2' } } },
    { t1: { source: a }, t2: { source: b } },
  );
  const built = buildScene(ir);
  assert.equal(built.counts.textures, 2);
  built.dispose();

  const tex = fakeTex('c');
  const pool = createTexturePool(new Map([['t', { source: tex, size: [1, 1] }]]));
  const x = pool.resolve('t', [2, 3]);
  const y = pool.resolve('t', [2, 3]);
  assert.equal(x, y, '同 id 同 repeat 必须复用同一个克隆');
  assert.equal(pool.count(), 2, '原图 + 1 个克隆');
  pool.dispose();
});
