/**
 * M3-3 实例化通道：分组、变换、拆组。
 *
 * 断言的是"画面/语义没变，只是 draw call 变少"：
 *   · 同几何 + 同套材质的 N 件 → 1 个 InstancedMesh，N 个实例
 *   · 凑不齐 2 件、透明、不可见的物件 → 仍是独立 Mesh（行为与做实例化前一致）
 *   · setTransforms 只写对应那一行 instanceMatrix，别的实例不动
 *   · patch 只影响一件 → 从组里摘出来，组内用最后一个实例补位，count 跟着减
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Color, Float32BufferAttribute, InstancedBufferAttribute, Matrix4 } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene, applyTransforms, fitShadowToScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyPatch, applyOverrides } = await import(pathToFileURL(path.join(ROOT, 'dist/build/patch.js')).href);

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const at = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

const geo = (slots = 1) => {
  const g = new BufferGeometry();
  const verts = 30 * slots;
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(verts * 3), 3));
  g.setIndex(Array.from({ length: verts }, (_, i) => i));
  for (let i = 0; i < slots; i++) g.addGroup(i * 30, 30, i);
  return g;
};

/** n 件同样的椅子，各自的 matrix 沿 x 排开 */
const chairs = (n, { material = 'cloth', extraItems = [], slots = 1 } = {}) => normalizeIR({
  version: 1,
  assets: { chair: { geometry: geo(slots), slots, uvMeters: [1, 1] } },
  materials: {
    cloth: { base: 'boucle', surface: { size: [0.2, 0.2], colors: ['#ddd6c8'], params: [34, 1, 0.95, 1], seed: 3 } },
    plain: { pbr: { color: '#cccccc', roughness: 0.9 } },
    glassy: { pbr: { color: '#cfe2f2', roughness: 0.1, alpha: 'blend' } },
  },
  items: [
    ...Array.from({ length: n }, (_, i) => ({
      id: `c${i}`,
      asset: 'chair',
      matrix: at(i * 1.5, 0, 0),
      materials: Array.from({ length: slots }, () => material),
    })),
    ...extraItems,
  ],
}).ir;

const matsOf = (built, id) => built.items.get(id).mesh.material;

test('同几何同材质的 4 件合成 1 个 InstancedMesh', () => {
  const built = buildScene(chairs(4));
  assert.equal(built.counts.groups, 1, `应该有 1 个实例组，实际 ${built.counts.groups}`);
  assert.equal(built.counts.instances, 4);
  assert.equal(built.counts.items, 4);
  assert.equal(built.counts.meshes, 1, '4 件应该只占 1 个 mesh');
  assert.equal(built.objects.size, 0, '进了组就不该再出现在 objects 里');

  const inst = built.items.get('c2').mesh;
  for (const id of ['c0', 'c1', 'c2', 'c3']) {
    assert.equal(built.items.get(id).mesh, inst, `${id} 应该指向同一个 InstancedMesh`);
  }
  assert.equal(inst.count, 4);
  const m = new Matrix4();
  inst.getMatrixAt(2, m);
  assert.deepEqual(m.toArray(), at(3, 0, 0), '第 3 个实例的矩阵就是第 3 件的矩阵');
  built.dispose();
});

test('材质不同就不合组（否则共用材质会互相污染）', () => {
  /* 两件 cloth + 一件 plain：cloth 那两件可以成组，plain 那件单着 */
  const built = buildScene(chairs(2, { material: 'cloth', extraItems: [
    { id: 'x1', asset: 'chair', matrix: at(9, 0, 0), materials: ['plain'] },
  ] }));
  assert.equal(built.counts.groups, 1, '只有同材质的 2 件成组');
  assert.equal(built.counts.instances, 2);
  assert.equal(built.counts.meshes, 2, '1 个实例组 + 1 个独立 Mesh');
  assert.deepEqual([...built.objects.keys()], ['x1'], '独立 Mesh 只有 plain 那件');
  built.dispose();
});

test('半透明件不进实例组', () => {
  const built = buildScene(chairs(3, { material: 'glassy' }));
  assert.equal(built.counts.groups, 0, '透明必须按距离排序，组内排不了');
  assert.equal(built.counts.meshes, 3);
  built.dispose();
});

test('不可见件单独成 Mesh，不占实例', () => {
  const ir = chairs(3, { extraItems: [
    { id: 'hidden', asset: 'chair', matrix: at(9, 0, 0), materials: ['cloth'], renderState: { visible: false } },
  ] });
  const built = buildScene(ir);
  assert.equal(built.counts.instances, 3, '只有可见的 3 件进组');
  assert.equal(built.items.get('hidden').group, null);
  assert.equal(built.items.get('hidden').mesh.visible, false);
  built.dispose();
});

test('多槽几何按整套槽位材质分组', () => {
  const built = buildScene(chairs(3, { material: 'cloth', slots: 2 }));
  assert.equal(built.counts.groups, 1, '两个槽一样的两件仍然可以并组');
  const inst = built.items.get('c0').mesh;
  assert.ok(Array.isArray(inst.material) && inst.material.length === 2, '多槽几何的实例仍是材质数组');
  built.dispose();
});

test('setTransforms 只动被打的那一件', () => {
  const built = buildScene(chairs(3));
  const inst = built.items.get('c1').mesh;
  const before = [0, 1, 2].map((i) => {
    const m = new Matrix4();
    inst.getMatrixAt(i, m);
    return m.toArray();
  });
  const warnings = applyTransforms(built, [{ id: 'c1', matrix: at(7, 0, 0) }]);
  assert.deepEqual(warnings, []);
  const after = [0, 1, 2].map((i) => {
    const m = new Matrix4();
    inst.getMatrixAt(i, m);
    return m.toArray();
  });
  assert.deepEqual(after[0], before[0], '第 0 个实例不该动');
  assert.deepEqual(after[2], before[2], '第 2 个实例不该动');
  assert.deepEqual(after[1], at(7, 0, 0), '第 1 个实例应该搬到新位置');
  assert.equal(built.counts.meshes, 1, '写矩阵不能增删对象');
  built.dispose();
});

test('patch 只改一件：从组里摘出来，组内补位、count 减一', () => {
  const built = buildScene(chairs(3));
  const merged = built.items.get('c1').mesh;
  const warnings = applyPatch(built, [
    { op: 'materials', id: 'c1', slots: [{ pbr: { color: '#ff0000' } }] },
  ], () => {});
  assert.deepEqual(warnings, []);

  const handle = built.items.get('c1');
  assert.equal(handle.group, null, '被 patch 的那件应该已经离开实例组');
  assert.notEqual(handle.mesh, merged);
  assert.equal(merged.count, 2, '组里剩下 2 个实例');
  assert.equal(built.counts.instances, 2);
  assert.equal(built.counts.meshes, 2, '一个组 + 一个独立 Mesh');

  /* 补位：原来第 3 个实例（c2）搬到空出来的第 2 个位置 */
  assert.equal(built.items.get('c2').instance, 1, 'c2 的实例下标应该跟着补位');
  const m = new Matrix4();
  merged.getMatrixAt(1, m);
  assert.deepEqual(m.toArray(), at(3, 0, 0), '补位后位置不能乱');
  built.dispose();
});

test('颜色/粗糙度参数走逐实例属性：不拆组、不影响别人', () => {
  const built = buildScene(chairs(3));
  const inst = built.items.get('c0').mesh;
  const beforeColor = new Color();
  inst.getColorAt(1, beforeColor);

  applyPatch(built, [{ op: 'materialParams', id: 'c0', slot: 0, params: { color: '#00ff00' } }], () => {});

  assert.notEqual(built.items.get('c0').group, null, '颜色能逐实例给，不该拆组');
  assert.equal(built.counts.instances, 3, '实例数不该变');
  assert.equal(built.counts.meshes, 1);

  const after = new Color();
  inst.getColorAt(0, after);
  assert.ok(after.g > after.r, 'c0 应该变绿');
  const other = new Color();
  inst.getColorAt(1, other);
  assert.equal(other.getHex(), beforeColor.getHex(), 'c1 的颜色不该被动到');
  built.dispose();
});

test('setOverrides 写属性：粗糙度/金属度/颜色各自落到对应实例', () => {
  /* 用没有基底的材质：基底材料的粗糙度是基底算出来的，不走逐实例属性（见下一个用例） */
  const built = buildScene(chairs(2, { material: 'plain' }));
  const inst = built.items.get('c1').mesh;
  const surf = inst.geometry.getAttribute('aSurf');
  assert.ok(surf instanceof InstancedBufferAttribute, '组几何必须带 aSurf');

  const warnings = applyOverrides(built, [{
    id: 'c1', params: { color: '#3366ff', roughness: 0.25, metalness: 0.8 },
  }], () => {});
  assert.deepEqual(warnings, []);

  const c = new Color();
  inst.getColorAt(1, c);
  assert.equal(c.getHexString(), '3366ff');
  assert.ok(Math.abs(surf.getX(1) - 0.25) < 1e-6);
  assert.ok(Math.abs(surf.getY(1) - 0.8) < 1e-6);
  /* 另一件保持原值 */
  const c0 = new Color();
  inst.getColorAt(0, c0);
  assert.notEqual(c0.getHexString(), '3366ff');
  assert.equal(built.counts.meshes, 1, 'setOverrides 不拆组、不增 mesh');
  built.dispose();
});

test('基底材料：粗糙度不走属性（基底自己写 roughnessFactor），颜色/金属度照旧', () => {
  const built = buildScene(chairs(2, { material: 'cloth' }));
  const g = built.items.get('c0').group;
  assert.equal(g.fast.color, true, '颜色可以逐实例');
  assert.equal(g.fast.roughness, false, '基底材料的粗糙度不参与，不能中性化');
  assert.equal(g.fast.metalness, true);
  /* 只改颜色 → 仍走快路，不拆组 */
  applyOverrides(built, [{ id: 'c0', params: { color: '#00ff00' } }], () => {});
  assert.notEqual(built.items.get('c0').group, null);
  /* 改粗糙度 → 必须拆组（否则会污染同组） */
  applyOverrides(built, [{ id: 'c0', params: { roughness: 0.2 } }], () => {});
  assert.equal(built.items.get('c0').group, null, '基底材料的粗糙度改不了属性，只能拆组');
  built.dispose();
});

test('setOverrides 用在不进组的件上：独立化材质，不污染共享材质', () => {
  const built = buildScene(chairs(1));
  const before = built.items.get('c0').mesh.material;
  applyOverrides(built, [{ id: 'c0', params: { color: '#ff0000', roughness: 0.1 } }], () => {});
  const after = built.items.get('c0').mesh.material;
  assert.notEqual(after, before, '应该换成本件独占的材质');
  assert.equal(built.items.get('c0').privateMats, true);
  assert.equal(after.color.getHexString(), 'ff0000');
  assert.ok(Math.abs(after.roughness - 0.1) < 1e-6);
  built.dispose();
});

test('拆组时把逐实例值一起烤进新材质（摘出来不能变样）', () => {
  const built = buildScene(chairs(2));
  applyOverrides(built, [{ id: 'c0', params: { color: '#ff8800', roughness: 0.3 } }], () => {});
  /* 显隐只动可见性、不换材质，正好用来验"拆组时把逐实例值烤回材质" */
  applyPatch(built, [{ op: 'visible', id: 'c0', visible: false }], () => {});
  const mat = built.items.get('c0').mesh.material;
  assert.equal(built.items.get('c0').group, null, '显隐必须拆组');
  assert.equal(mat.color.getHexString(), 'ff8800', '拆组后颜色应该保持覆盖后的值');
  assert.ok(Math.abs(mat.roughness - 0.3) < 1e-6, '粗糙度也要保持');
  built.dispose();
});

test('显隐：从组里摘出来（组内没法单独隐藏）', () => {
  const built = buildScene(chairs(2));
  applyPatch(built, [{ op: 'visible', id: 'c0', visible: false }], () => {});
  assert.equal(built.items.get('c0').group, null);
  assert.equal(built.items.get('c0').mesh.visible, false);
  assert.equal(built.counts.instances, 1);
  built.dispose();
});

test('组空了就把 InstancedMesh 从场景里摘掉', () => {
  const built = buildScene(chairs(2));
  applyPatch(built, [{ op: 'materials', id: 'c0', slots: [null] }], () => {});
  applyPatch(built, [{ op: 'materials', id: 'c1', slots: [null] }], () => {});
  assert.equal(built.groups.length, 0, '两个都摘走之后组应该消失');
  assert.equal(built.counts.instances, 0);
  assert.doesNotThrow(() => fitShadowToScene(built.root), '组被移除后阴影拟合不能炸');
  built.dispose();
});

test('未知 id 只告警，不抛', () => {
  const built = buildScene(chairs(2));
  const warnings = applyTransforms(built, [{ id: 'nope', matrix: identity() }]);
  assert.equal(warnings[0].code, 'TRANSFORM_UNKNOWN_ID');
  built.dispose();
});
