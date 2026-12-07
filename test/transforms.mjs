import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Float32BufferAttribute, Matrix4 } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene, applyTransforms } = await import(
  pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href
);

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const geo = () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(90), 3));
  g.setIndex(Array.from({ length: 30 }, (_, i) => i));
  g.addGroup(0, 30, 0);
  return g;
};

const builtFor = (up = 'y') => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { chair: { geometry: geo(), up } },
    materials: {},
    items: [{ id: 'c1', asset: 'chair', matrix: identity() }],
    lights: { slots: [] },
  });
  return buildScene(ir);
};

test('setTransforms 只写矩阵：mesh.matrix = item.matrix × asset.fix', () => {
  const built = builtFor();
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0.5, -1, 1];
  const warnings = applyTransforms(built, [{ id: 'c1', matrix: moved }]);

  assert.deepEqual(warnings, []);
  const expected = new Matrix4().fromArray(moved).multiply(built.fixes.get('c1'));
  assert.deepEqual(built.objects.get('c1').matrix.toArray(), expected.toArray());
  assert.equal(built.objects.get('c1').matrixWorldNeedsUpdate, true);
  assert.equal(built.objects.size, 1, '变换通道不能增删物件');
});

test('Y-up 资产的 fix 仍然参与：变换不会丢掉单位/轴向修正', () => {
  const built = builtFor('y');
  applyTransforms(built, [{ id: 'c1', matrix: identity() }]);
  const expected = new Matrix4().fromArray(identity()).multiply(built.fixes.get('c1'));
  assert.deepEqual(built.objects.get('c1').matrix.toArray(), expected.toArray());
  assert.notDeepEqual(built.objects.get('c1').matrix.toArray(), identity());
});

test('Z-up 资产不换轴：fix 只剩缩放（这里是单位阵）', () => {
  const built = builtFor('z');
  assert.deepEqual(built.fixes.get('c1').toArray(), identity());
  applyTransforms(built, [{ id: 'c1', matrix: identity() }]);
  assert.deepEqual(built.objects.get('c1').matrix.toArray(), identity());
});

test('坏 id / 坏矩阵只写 warning，不抛异常、不影响其他物件', () => {
  const built = builtFor('z');
  const warnings = applyTransforms(built, [
    { id: 'missing', matrix: identity() },
    { id: 'c1', matrix: [1, 2, 3] },
  ]);
  assert.deepEqual(warnings.map(w => w.code), ['TRANSFORM_UNKNOWN_ID', 'TRANSFORM_BAD_MATRIX']);
  assert.deepEqual(built.objects.get('c1').matrix.toArray(), identity());
  assert.doesNotThrow(() => applyTransforms(built, [{ id: 'c1', matrix: identity() }]));
});
