import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const describeMod = await import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href);
const pipeMod = await import(pathToFileURL(path.join(ROOT, 'dist/pipeline/createPipeline.js')).href);

const shortKey = k => k.replace(/^pipeline\./, '');

test('describe() 版本与唯一键', () => {
  const d = describeMod.describeRenderer();
  assert.equal(d.version, 1);
  const keys = d.params.map(p => p.key);
  assert.equal(new Set(keys).size, keys.length, 'schema key 不能重复');
  for (const p of d.params) {
    assert.ok(p.label && p.group, `${p.key} 缺 label/group`);
    assert.ok(p.scope && p.affects && p.cost, `${p.key} 缺 scope/affects/cost`);
    assert.notEqual(p.def, undefined, `${p.key} 缺默认值`);
  }
});

test('验收 #24：标 uniform 的参数就是实现里不重建的那些', () => {
  const d = describeMod.describeRenderer();
  const uniform = new Set(d.params
    .filter(p => p.affects === 'uniform' && p.key.startsWith('pipeline.'))
    .map(p => shortKey(p.key)));
  assert.deepEqual(uniform, new Set(pipeMod.PIPELINE_UNIFORM_KEYS));

  const regroup = new Set(d.params
    .filter(p => p.affects === 'regroup')
    .map(p => shortKey(p.key)));
  assert.deepEqual(regroup, new Set([
    ...pipeMod.PIPELINE_TOPOLOGY_KEYS,
    ...pipeMod.PIPELINE_MIXED_KEYS,
  ]));
});

test('describe() 默认值跟随当前管线参数', () => {
  const d = describeMod.describeRenderer({
    ...pipeMod.DEFAULT_PIPELINE,
    aoRadius: 0.8,
    dofAperture: 2.5,
  });
  const byKey = Object.fromEntries(d.params.map(p => [p.key, p]));
  assert.equal(byKey['pipeline.aoRadius'].def, 0.8);
  assert.equal(byKey['pipeline.dofAperture'].def, 2.5);
});

test('describe() 自报的能力与已有基底一致', () => {
  const d = describeMod.describeRenderer();
  assert.equal(d.capabilities.ao, 1);
  assert.equal(d.capabilities.dof, 1);
  assert.equal(d.capabilities.transforms, 1);
  assert.equal(d.capabilities.patch, 1, 'M3-2 已落地 patch');
  assert.equal(d.capabilities.overrides, 1, 'M3-4 已落地 setOverrides');
  assert.equal(d.capabilities.textures, 1, 'M2-4 已落地贴图通道');
  assert.equal(d.capabilities.selection, 0, '选中/描边归调用者，库永远报 0');
  assert.equal(d.capabilities.overlay, 1);
  assert.equal(d.capabilities.instancing, 0, 'M3 才做实例化，不能提前许诺');
  for (const name of ['oak', 'plaster', 'boucle', 'rug']) {
    assert.ok(d.bases.includes(name), `缺基底 ${name}`);
  }
  /* baseParams：调用者据此生成材质编辑器，不能只有名字没有默认值和语义 */
  const oak = d.baseParams.oak;
  assert.ok(oak, 'baseParams 缺 oak');
  assert.equal(oak.params.length, 4);
  assert.equal(oak.labels.length, 4, '参数名要和参数一一对应');
  assert.equal(oak.ranges.length, 4, '每个参数都要有建议范围');
  assert.deepEqual(oak.colors.length, 3);
  assert.ok(d.baseParams.walnut, '别名也要有 baseParams，否则下拉里出现空白项');
});
