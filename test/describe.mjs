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
  assert.equal(d.capabilities.instancing, 1, 'M3-3 已落地实例化');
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

  /* baseCategory：UI 靠它给下拉加前缀（"木-蜜色橡木"）。必须覆盖每一个可写的名字，
     否则那一项在界面上没有分类前缀；兜底基底归到 paint（和参数面裁剪同一口径）。 */
  const SIX = new Set(['wood', 'stone', 'metal', 'fabric', 'paint', 'transparent']);
  for (const name of d.bases) {
    assert.ok(SIX.has(d.baseCategory[name]), `${name} 缺分类（或不是六类之一：${d.baseCategory[name]}）`);
  }
  assert.equal(d.baseCategory.oak, 'wood');
  assert.equal(d.baseCategory.terrazzo, 'stone');
  assert.equal(d.baseCategory.plaster, 'paint');
  assert.equal(d.baseCategory.generic, 'paint', 'generic 的声明是 generic，但对外的类别口径是 paint');
});

test('describe() 给出纹样出厂参数（调用者不该自己抄一张表）', () => {
  const d = describeMod.describeRenderer();
  assert.deepEqual(Object.keys(d.overlayDefault).sort(), ['checker', 'herringbone', 'plank', 'stripe', 'tile']);
  for (const [kind, v] of Object.entries(d.overlayDefault)) {
    assert.ok(v.cell[0] > 0 && v.cell[1] > 0, `${kind} 没有格子`);
    assert.ok(v.seam > 0, `${kind} 没有缝宽（0 的缝等于不画）`);
    assert.ok(v.depth > 0, `${kind} 没有缝深（缝色混不进去）`);
    assert.match(String(v.color), /^#[0-9a-f]{6}$/i, `${kind} 缝色不是十六进制`);
  }
  /* 地板（scenes 里手写的板条）与出厂格子一致 → 面板上"缩放 1 倍"不是谎报 */
  assert.deepEqual(d.overlayDefault.plank.cell, [1.9, 0.4]);
});
