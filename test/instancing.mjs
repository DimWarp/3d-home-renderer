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
import { BufferGeometry, Float32BufferAttribute, Matrix4 } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene, applyTransforms, fitShadowToScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyPatch } = await import(pathToFileURL(path.join(ROOT, 'dist/build/patch.js')).href);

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

test('patch 参数也只影响那一件', () => {
  const built = buildScene(chairs(3));
  applyPatch(built, [{ op: 'materialParams', id: 'c0', slot: 0, params: { color: '#00ff00' } }], () => {});
  const left = buildScene(chairs(3));
  /* 另一件还在组里，材质仍是原来那个共享实例 */
  assert.ok(matsOf(built, 'c1') instanceof Object);
  assert.equal(built.items.get('c1').group !== null, true, 'c1 还在组里');
  assert.equal(built.items.get('c0').group, null);
  left.dispose();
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
