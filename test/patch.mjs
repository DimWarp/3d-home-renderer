import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Float32BufferAttribute } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyPatch } = await import(pathToFileURL(path.join(ROOT, 'dist/build/patch.js')).href);

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** slots：一个几何里有几段 group（= 几个材质槽） */
const geo = (slots = 1) => {
  const g = new BufferGeometry();
  const verts = 30 * slots;
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(verts * 3), 3));
  g.setIndex(Array.from({ length: verts }, (_, i) => i));
  for (let i = 0; i < slots; i++) g.addGroup(i * 30, 30, i);
  return g;
};

const builtFor = (slots = 1, matId = 'cloth') => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { chair: { geometry: geo(slots), slots, uvMeters: [1, 1] } },
    materials: {
      cloth: { base: 'boucle', surface: { size: [0.2, 0.2], colors: ['#ddd6c8'], params: [34, 1, 0.95, 1], seed: 3 } },
      plain: { pbr: { color: '#cccccc', roughness: 0.9 } },
    },
    items: [{ id: 'c1', asset: 'chair', matrix: identity(), materials: Array(slots).fill(matId) }],
    lights: { slots: [] },
  });
  return buildScene(ir);
};

const OAK = {
  base: 'oak',
  surface: { size: [1.6, 0.4], colors: ['#c99a62', '#93612e', '#6a431f'], params: [14, 0.9, 0.12, 0.46], seed: 16 },
  pattern: { kind: 'plank', cell: [1.9, 0.4], seam: 0.0055, depth: 0.58, tint: 0.17, color: '#2a1a0e' },
  bump: { scale: 30, amount: 0.16 },
};

test('换槽位材质：只换指定的槽，其余槽不动', () => {
  const built = builtFor(2);
  const mesh = built.objects.get('c1');
  const before = mesh.material.slice();

  const warnings = applyPatch(built, [{ op: 'materials', id: 'c1', slots: [OAK] }], () => {});
  assert.deepEqual(warnings, []);
  assert.notEqual(mesh.material[0], before[0], '槽 0 没换材质');
  assert.equal(mesh.material[1], before[1], '槽 1 不该被动');
  assert.equal(built.patchMats.size, 1);
});

test('slots 里的 undefined = 这个槽不动（只改一个槽不用把其他槽重发一遍）', () => {
  const built = builtFor(2);
  const mesh = built.objects.get('c1');
  const before = mesh.material.slice();
  applyPatch(built, [{ op: 'materials', id: 'c1', slots: [undefined, OAK] }], () => {});
  assert.equal(mesh.material[0], before[0], '槽 0 不该被动');
  assert.notEqual(mesh.material[1], before[1], '槽 1 没换');
});

test('同一描述符再次 patch 命中缓存，不会越建越多', () => {
  const built = builtFor(2);
  applyPatch(built, [{ op: 'materials', id: 'c1', slots: [OAK] }], () => {});
  const first = built.objects.get('c1').material[0];
  applyPatch(built, [{ op: 'materials', id: 'c1', slots: [OAK] }], () => {});
  assert.equal(built.objects.get('c1').material[0], first);
  assert.equal(built.patchMats.size, 1, '同描述符应该复用同一个材质实例');
});

test("slots: [null] 换回库的默认中性材质，不报错", () => {
  const built = builtFor(1);
  const warnings = applyPatch(built, [{ op: 'materials', id: 'c1', slots: [null] }], () => {});
  assert.deepEqual(warnings, []);
  const mat = built.objects.get('c1').material;
  assert.ok(mat, '槽位不该被清空');
  assert.equal(mat.name, '__default');
});

test('材质参数只写 uniform：不换材质实例、即时生效', () => {
  const built = builtFor(1);
  applyPatch(built, [{ op: 'materials', id: 'c1', slots: [OAK] }], () => {});
  const mat = built.objects.get('c1').material;
  const u = mat.userData.h3d.uniforms;

  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'c1', slot: 0,
    params: { colors: ['#ff0000'], size: [3, 2], params: [8], bump: 0.5, seam: 0.01 },
  }], () => {});

  assert.deepEqual(warnings, []);
  assert.equal(built.objects.get('c1').material, mat, '调参不该换掉材质实例');
  assert.equal(u.uC0.value.getHexString(), 'ff0000');
  assert.equal(u.uSize.value.x, 3);
  assert.equal(u.uSize.value.y, 2);
  assert.equal(u.uP.value.x, 8, '基底第一个参数（橡木=环数）没写进去');
  assert.ok(Math.abs(u.uBump.value - mat.userData.h3d.baseBump * 0.5) < 1e-6);
  assert.ok(Math.abs(u.uPatP.value.z - 0.01) < 1e-6, '缝宽没写进 uPatP.z');
});

test('纯色材质调基底专属参数：给 warning，但不抛异常', () => {
  const built = builtFor(1, 'plain');
  const mesh = built.objects.get('c1');
  const seen = [];
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'c1', slot: 0, params: { colors: ['#fff'], roughness: 0.4 },
  }], (w) => seen.push(w));

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'PATCH_PARAM_UNSUPPORTED');
  assert.equal(mesh.material.roughness, 0.4, '平色材质的粗糙度应该直接写进材质');
});

test('显隐：只改 visible，不动材质与拓扑', () => {
  const built = builtFor(1);
  const mesh = built.objects.get('c1');
  const mat = mesh.material;
  applyPatch(built, [{ op: 'visible', id: 'c1', visible: false }], () => {});
  assert.equal(mesh.visible, false);
  assert.equal(mesh.material, mat);
  assert.equal(built.objects.size, 1);
});

test('坏 id / 坏 op / 越界槽位：只写 warning', () => {
  const built = builtFor(1);
  const warnings = applyPatch(built, [
    { op: 'visible', id: 'nope', visible: false },
    { op: 'nonsense', id: 'c1' },
    { op: 'materialParams', id: 'c1', slot: 5, params: { roughness: 0.2 } },
    null,
  ], () => {});
  assert.deepEqual(warnings.map(w => w.code), [
    'PATCH_UNKNOWN_ID', 'PATCH_BAD_OP', 'PATCH_BAD_SLOT', 'PATCH_BAD_OP',
  ]);
});

test('dispose 一并释放 patch 建出来的材质', () => {
  const built = builtFor(1);
  applyPatch(built, [{ op: 'materials', id: 'c1', slots: [OAK] }], () => {});
  const mat = built.objects.get('c1').material;
  let disposed = false;
  mat.addEventListener('dispose', () => { disposed = true; });

  built.dispose();
  assert.equal(disposed, true);
  assert.equal(built.patchMats.size, 0);
});

test('自发光：灯泡开关只写两个 uniform，不换材质、不触发重编译', () => {
  const built = builtFor(1);
  const mesh = built.objects.get('c1');
  const mat = mesh.material;
  const before = mat.emissive.clone();

  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'c1', slot: 0,
    params: { emissive: { color: '#ffd9a0', intensity: 6 } },
  }], () => {});

  assert.deepEqual(warnings, []);
  assert.equal(mesh.material, mat, '同一块材质，只是改数值');
  assert.equal(mat.emissive.getHexString(), 'ffd9a0');
  assert.equal(mat.emissiveIntensity, 6, '强度可以大于 1：中间缓冲是 HalfFloat，辉光拿得到');
  assert.notDeepEqual(mat.emissive.toArray(), before.toArray());

  applyPatch(built, [{ op: 'materialParams', id: 'c1', slot: 0, params: { emissive: { intensity: 0 } } }], () => {});
  assert.equal(mat.emissiveIntensity, 0, '关灯=强度归零，不删材质');
});

test('自发光超范围：负数按 0，非数字只告警不改', () => {
  const built = builtFor(1);
  const mat = built.objects.get('c1').material;
  applyPatch(built, [{ op: 'materialParams', id: 'c1', slot: 0, params: { emissive: { intensity: 3 } } }], () => {});
  const warnings = applyPatch(built, [{
    op: 'materialParams', id: 'c1', slot: 0,
    params: { emissive: { intensity: -2 } },
  }], () => {});
  assert.equal(mat.emissiveIntensity, 0);
  assert.deepEqual(warnings, []);

  const bad = applyPatch(built, [{
    op: 'materialParams', id: 'c1', slot: 0,
    params: { emissive: { intensity: Number.NaN } },
  }], () => {});
  assert.equal(mat.emissiveIntensity, 0, 'NaN 不能流进 uniform');
  assert.deepEqual(bad.map((w) => w.code), ['PATCH_BAD_VALUE']);
});
